import { homedir } from "node:os"
import { join, isAbsolute } from "node:path"
import { readFile, realpath, stat } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { Plugin } from "@opencode/plugin"
import { OpenCode } from "@opencode/client"
import { Service, fallback } from "@opencode/client/service"
import { createBridge, serialQueue } from "./bridge.js"
import { runSocket, slackApi } from "./socket.js"
import { slackDownload, slackUpload } from "./files.js"
import { openStore } from "./store.js"
import { initial, validate } from "./settings.js"
import { Slack } from "./rpc.js"
import { progressTool } from "./progress.js"
import { slackTools } from "./slack-tools.js"

const events = ["session.inbox.delivered", "session.inbox.cancelled", "session.execution.started", "session.step.ended", "session.execution.failed", "session.execution.succeeded", "session.execution.interrupted", "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled"]
const registry = Symbol.for("slack-socket.runtime.v1")

async function localClient() {
  const endpoint = await Service.discover()
  if (!endpoint) throw new Error("OpenCode's shared background service is unavailable.")
  const registration = JSON.parse(await readFile(fallback(), "utf8"))
  if (registration.pid !== process.pid || registration.url !== endpoint.url) {
    throw new Error("Use the OpenCode shared background service for this plugin.")
  }
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
}

function runtime() {
  const directory = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode-slack")
  const store = openStore(directory)
  let config = store.settings()
  let status = "Disabled"
  let controller, running, formWorker, currentBridge
  const lifetime = new AbortController()
  const serialize = serialQueue()
  const report = () => console.error("[slack-socket] An event could not be delivered.")

  function settings() {
    return { enabled: config.enabled, agent: config.agent, users: config.users, channels: config.channels,
      allowAttachmentOnly: config.allowAttachmentOnly ?? initial.allowAttachmentOnly,
      revision: config.revision, hasAppToken: Boolean(config.appToken || process.env.SLACK_APP_TOKEN),
      hasBotToken: Boolean(config.botToken || process.env.SLACK_BOT_TOKEN), status }
  }

  async function connect(snapshot, signal) {
    const appToken = snapshot.appToken || process.env.SLACK_APP_TOKEN
    const botToken = snapshot.botToken || process.env.SLACK_BOT_TOKEN
    while (!signal.aborted) {
      const connection = new AbortController()
      const active = AbortSignal.any([signal, connection.signal])
      let bridge, socket, botConnection, slackIdentity
      const tasks = new Set()
      function track(task) {
        tasks.add(task)
        const done = () => tasks.delete(task)
        void task.then(done, done)
        return task
      }
      try {
        const client = await localClient()
        const deliveries = serialQueue()
        for await (const event of client.event.subscribe({ types: events, signal: active })) {
          if (event.type === "server.connected" && !socket) {
            socket = runSocket({ appToken, botToken, signal: active,
              status: value => { if (!active.aborted) status = value },
              report,
               onIdentity: async identity => {
                if (identity.team !== slackIdentity?.team || identity.bot !== slackIdentity?.bot) {
                  botConnection?.abort()
                  botConnection = new AbortController()
                  const signal = AbortSignal.any([active, botConnection.signal])
                  bridge = createBridge({ store, config: snapshot, identity, client, signal, report, track,
                    call: (method, body, execution = signal) => slackApi(method, botToken, body, execution),
                    download: (url, execution = signal, options) => slackDownload(url, botToken, execution, options),
                    upload: (url, bytes, execution = signal) => slackUpload(url, bytes, execution) })
                  slackIdentity = identity
                  currentBridge = bridge
                }
                // Requests may already be pending when the plugin reconnects or its config changes.
                await bridge.pending().catch(report)
              },
              handle: (frame, ack) => track(frame.type === "events_api" ? bridge.incoming(frame.payload)
                : frame.type === "interactive" ? bridge.interactive(frame.payload, ack) : Promise.resolve()),
            })
          } else if (bridge) {
            const current = bridge
            const key = event.data.sessionID ?? event.data.form?.sessionID
            void track(deliveries(key, () => current.event(event))).catch(report)
          }
        }
      } catch {
        if (!signal.aborted) status = "Cannot connect to the OpenCode background service; retrying"
      } finally {
        connection.abort()
        if (currentBridge === bridge) currentBridge = undefined
        await socket
        await Promise.allSettled([...tasks])
      }
      if (!signal.aborted) await delay(3000, undefined, { signal }).catch(() => {})
    }
  }

  function start() {
    if (!config.enabled) { status = "Disabled"; return }
    status = "Connecting"
    controller = new AbortController()
    running = connect(config, controller.signal).catch(report)
  }
  const save = input => serialize("config", async () => {
    lifetime.signal.throwIfAborted()
    const next = validate(input, config, process.env)
    await localClient() // A separate `opencode --standalone` must not mutate the shared profile.
    store.save(next)
    controller?.abort()
    config = next
    await running
    if (!lifetime.signal.aborted) start()
    return settings()
  })

  // Web clients cannot load desktop extensions. Core session forms work in both clients.
  // Poll only outstanding local settings forms, including ones opened before a service restart.
  function watchForms() {
    if (formWorker || !store.forms().length) return
    const signal = lifetime.signal
    formWorker = (async () => {
      while (!signal.aborted && store.forms().length) {
        try {
          const client = await localClient()
          for (const row of store.forms()) {
            let form
            try { form = await client.session.form.get({ sessionID: row.session, formID: row.id }, { signal }) }
            catch (e) {
              if (["SessionNotFoundError", "FormNotFoundError"].includes(e._tag)) store.dropForm(row.id)
              continue
            }
            if (form.state.status === "pending") continue
            if (form.state.status === "answered") {
              let text = "Slack settings saved."
              try {
                const a = form.state.answer
                await save({ enabled: a.enabled === true, agent: a.agent || "", users: a.users || "",
                  channels: a.channels || "",
                  ...(typeof a.allowAttachmentOnly === "boolean" ? { allowAttachmentOnly: a.allowAttachmentOnly } : {}),
                  revision: row.revision })
              } catch (e) { text = `Slack settings not saved: ${e.message}` }
              await client.session.synthetic({ sessionID: row.session, text }, { signal })
            }
            store.dropForm(row.id)
          }
        } catch { if (!signal.aborted) report() }
        await delay(1200, undefined, { signal }).catch(() => {})
      }
    })().finally(() => { formWorker = undefined })
  }
  async function configure(sessionID) {
    const client = await localClient()
    let id = sessionID
    while (id) {
      if (store.thread(id)) throw new Error("Open settings in a separate local OpenCode session.")
      id = (await client.session.get({ sessionID: id })).parentID
    }
    const revision = config.revision
    const form = await client.session.form.create({ sessionID, title: `Slack settings · ${status}`, fields: [
      { type: "boolean", key: "enabled", title: "Enable Slack Socket Mode", default: config.enabled,
        description: "Credentials come from Desktop settings or SLACK_APP_TOKEN and SLACK_BOT_TOKEN on the service." },
      { type: "string", key: "users", title: "Allowed Slack member IDs", description: "Comma-separated. Empty denies everyone.", default: config.users },
      { type: "string", key: "channels", title: "Allowed channel IDs", description: "Empty allows joined channels and DMs with allowed members.", default: config.channels },
      { type: "string", key: "agent", title: "Agent ID for new threads", description: "Empty uses your OpenCode default.", default: config.agent },
      { type: "boolean", key: "allowAttachmentOnly", title: "Allow attachment-only messages",
        description: "Admit Slack messages with files or images and no text.",
        default: config.allowAttachmentOnly ?? initial.allowAttachmentOnly },
    ] })
    store.addForm(form.id, sessionID, revision)
    watchForms()
  }
  start()
  watchForms()
  return {
    store, settings, save, configure, refs: 0,
    async tool(name, args, context, authorize, authorizeFile) {
      if (!currentBridge) throw new Error("No active Slack connection.")
      return currentBridge.tool(name, args, context, authorize, authorizeFile)
    },
    async note(sessionID, text) {
      if (!currentBridge) throw new Error("No active Slack connection.")
      await currentBridge.note(sessionID, text)
    },
    async close() {
      lifetime.abort()
      controller?.abort()
      await serialize("config", async () => {})
      await Promise.allSettled([running, formWorker])
      store.close()
    },
  }
}

export default Plugin.define({
  id: "slack-socket",
  async setup(ctx) {
    // Locations are loaded independently; one server process owns one Socket Mode listener.
    const shared = globalThis[registry] ??= runtime()
    shared.refs++
    async function release() {
      if (--shared.refs === 0) {
        delete globalThis[registry]
        await shared.close()
      }
    }
    try {
      await ctx.rpc.register(Slack, {
        settings: async () => shared.settings(),
        save: async (input, call) => {
          try { return await shared.save(input) }
          catch (e) { return call.error("invalid", e.message, {}) }
        },
      })
      await ctx.command.transform(editor => editor.add({ name: "slack-settings",
        description: "Configure the Slack agent and access list", execute: ({ sessionID }) => shared.configure(sessionID) }))
      await ctx.tool.transform(editor => {
        for (const tool of slackTools) editor.add({ ...tool,
          execute: (args, context) => shared.tool(tool.name, args, context,
            resource => ctx.permission.assert({
              sessionID: context.sessionID, agent: context.agent, action: tool.name, resources: [resource],
              source: { type: "tool", messageID: context.messageID, id: context.id },
            }),
            filePath => ctx.permission.assert({
              sessionID: context.sessionID, agent: context.agent, action: "read", resources: [filePath],
              source: { type: "tool", messageID: context.messageID, id: context.id },
            })),
        })
      })
      await ctx.tool.transform(editor => editor.add({ ...progressTool,
        execute: async ({ text }, context) => {
          context.signal.throwIfAborted()
          await shared.note(context.sessionID, text)
          return { content: "Noted. Continue with the task." }
        },
      }))
      await ctx.tool.transform(editor => editor.add({
        name: "slack_set_project", description: "Move this Slack thread's OpenCode session to an existing project directory.",
        input: { type: "object", properties: { directory: { type: "string" } }, required: ["directory"], additionalProperties: false },
        execute: async ({ directory }, context) => {
          if (!shared.store.thread(context.sessionID)) throw new Error("Only available in Slack thread sessions.")
          if (!isAbsolute(directory) || !(await stat(directory)).isDirectory()) throw new Error("Use an existing absolute project directory.")
          const path = await realpath(directory)
          await ctx.permission.assert({ sessionID: context.sessionID, agent: context.agent, action: "slack_set_project", resources: [path] })
          await ctx.session.move({ sessionID: context.sessionID, directory: path, delivery: "steer" }, { signal: context.signal })
          return { content: `Requested project change at the next step boundary: ${path}` }
        },
      }))
    } catch (e) { await release(); throw e }
    return release
  },
})
