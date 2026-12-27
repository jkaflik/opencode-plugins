import { homedir } from "node:os"
import { join, isAbsolute } from "node:path"
import { readFile, realpath, stat } from "node:fs/promises"
import { setTimeout as delay } from "node:timers/promises"
import { Plugin } from "@opencode/plugin"
import { OpenCode } from "@opencode/client"
import { Service, fallback } from "@opencode/client/service"
import { createBridge, serialQueue } from "./bridge.js"
import { redactTokens, runSocket, slackApi } from "./socket.js"
import { slackDownload, slackUpload } from "./files.js"
import { openStore } from "./store.js"
import { allows, initial, validate } from "./settings.js"
import { Slack } from "./rpc.js"
import { progressTool } from "./progress.js"
import { slackTools } from "./slack-tools.js"

const events = ["session.inbox.delivered", "session.inbox.cancelled", "session.execution.started", "session.step.ended", "session.execution.failed", "session.execution.succeeded", "session.execution.interrupted", "permission.asked", "permission.replied", "form.created", "form.replied", "form.cancelled"]
const registry = Symbol.for("slack-socket.runtime.v1")
const MAX_BUFFERED_EVENTS = 256
const DEFAULT_SSE_TIMING = { connectTimeoutMs: 15000, idleTimeoutMs: 60000 }

function formatError(error) {
  if (error instanceof Error) return redactTokens(error.stack || error.message)
  return redactTokens(error ?? "unknown error")
}

function makeLogger() {
  const log = (level, message, error) => {
    const fn = level === "error" ? console.error : level === "warn" ? console.warn : console.info
    const suffix = error === undefined ? "" : ` (${formatError(error)})`
    fn(`[slack-socket] ${redactTokens(message)}${suffix}`)
  }
  const report = (error, context = "Event delivery error") => {
    log("error", context, error)
  }
  return { log, report }
}

async function localClient(signal) {
  signal?.throwIfAborted()
  const endpoint = await Service.discover()
  signal?.throwIfAborted()
  if (!endpoint) throw new Error("OpenCode's shared background service is unavailable.")
  const registration = JSON.parse(await readFile(fallback(), "utf8"))
  if (registration.pid !== process.pid || registration.url !== endpoint.url) {
    throw new Error("Use the OpenCode shared background service for this plugin.")
  }
  return OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
}

export async function runConnectionCycle({
  client, signal, startSocket, createBridgeForIdentity, onBridgeChange, setStatus, report, log,
  timing = DEFAULT_SSE_TIMING,
}) {
  const { connectTimeoutMs, idleTimeoutMs } = { ...DEFAULT_SSE_TIMING, ...timing }
  const connection = new AbortController()
  const active = AbortSignal.any([signal, connection.signal])
  let bridge, socket, botConnection, slackIdentity
  let sawConnected = false
  let connectTimer = null
  let idleTimer = null
  let stalled = false
  const buffered = []
  const tasks = new Set()
  const deliveries = serialQueue()

  function track(task) {
    tasks.add(task)
    const done = () => tasks.delete(task)
    void task.then(done, done)
    return task
  }

  function dispatchEvent(current, event) {
    const key = event?.data?.sessionID ?? event?.data?.form?.sessionID
    void track(deliveries(key, () => current.event(event))).catch(err => report(err, `event ${event?.type ?? "unknown"}`))
  }

  function resetIdleTimer() {
    clearTimeout(idleTimer)
    if (active.aborted) return
    idleTimer = setTimeout(() => {
      stalled = true
      log?.("warn", `OpenCode SSE stream stalled (no activity for ${idleTimeoutMs}ms); reconnecting`)
      connection.abort()
    }, idleTimeoutMs)
  }

  connectTimer = setTimeout(() => {
    stalled = true
    log?.("warn", `Timed out waiting for OpenCode SSE server.connected after ${connectTimeoutMs}ms; reconnecting`)
    connection.abort()
  }, connectTimeoutMs)

  try {
    for await (const event of client.event.subscribe({
      types: events,
      signal: active,
      onActivity: () => { if (!active.aborted && sawConnected) resetIdleTimer() },
    })) {
      if (event?.type === "server.connected") {
        sawConnected = true
        clearTimeout(connectTimer); connectTimer = null
        resetIdleTimer()
        if (!socket) {
          socket = startSocket({
            signal: active,
            status: value => { if (!active.aborted) setStatus(value) },
            onIdentity: async identity => {
              if (identity.team !== slackIdentity?.team || identity.bot !== slackIdentity?.bot) {
                botConnection?.abort()
                botConnection = new AbortController()
                const botSignal = AbortSignal.any([active, botConnection.signal])
                bridge = createBridgeForIdentity({ identity, signal: botSignal, track })
                slackIdentity = identity
                onBridgeChange?.(bridge)
                for (const queued of buffered.splice(0)) dispatchEvent(bridge, queued)
              }
              // Requests may already be pending when the plugin reconnects or its config changes.
              await bridge.pending().catch(err => report(err, "pending recovery"))
            },
            handle: (frame, ack) => track(
              !bridge ? Promise.resolve()
                : frame.type === "events_api" ? bridge.incoming(frame.payload)
                : frame.type === "interactive" ? bridge.interactive(frame.payload, ack)
                : Promise.resolve(),
            ),
          })
        }
        continue
      }
      if (bridge) {
        dispatchEvent(bridge, event)
      } else if (sawConnected) {
        if (buffered.length >= MAX_BUFFERED_EVENTS) {
          buffered.shift()
          log?.("warn", "Dropped oldest buffered SSE event while awaiting Slack identity")
        }
        buffered.push(event)
      }
    }
    if (!signal.aborted) {
      setStatus("Reconnecting to OpenCode service")
      if (!stalled) log?.("warn", "OpenCode SSE stream ended; reconnecting")
    }
  } catch (error) {
    if (stalled && !signal.aborted) {
      setStatus("Reconnecting to OpenCode service")
      return
    }
    throw error
  } finally {
    clearTimeout(connectTimer)
    clearTimeout(idleTimer)
    connection.abort()
    if (bridge) onBridgeChange?.(undefined, bridge)
    await socket
    await Promise.allSettled([...tasks])
  }
}

function runtime() {
  const directory = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode-slack")
  const store = openStore(directory)
  let config = store.settings()
  let status = "Disabled"
  let controller, running, formWorker, currentBridge
  const lifetime = new AbortController()
  const serialize = serialQueue()
  const inflight = new Set()
  const { log, report } = makeLogger()

  function setStatus(next) {
    if (next !== status) {
      status = next
      log("info", `status: ${next}`)
    }
  }

  function trackInflight(task) {
    inflight.add(task)
    const done = () => inflight.delete(task)
    void task.then(done, done)
    return task
  }

  function reqOpts(ms = 15000) {
    return { signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(ms)]) }
  }

  function envOnlyTokens() {
    return process.env.SLACK_TOKENS_FROM_ENV === "1" || process.env.SLACK_TOKENS_FROM_ENV === "true"
  }

  function settings() {
    const envOnly = envOnlyTokens()
    return { enabled: config.enabled, agent: config.agent, users: config.users, channels: config.channels,
      allowAttachmentOnly: config.allowAttachmentOnly ?? initial.allowAttachmentOnly,
      revision: config.revision,
      hasAppToken: Boolean(envOnly ? process.env.SLACK_APP_TOKEN : (config.appToken || process.env.SLACK_APP_TOKEN)),
      hasBotToken: Boolean(envOnly ? process.env.SLACK_BOT_TOKEN : (config.botToken || process.env.SLACK_BOT_TOKEN)), status }
  }

  async function connect(snapshot, signal) {
    const envOnly = envOnlyTokens()
    const appToken = envOnly ? process.env.SLACK_APP_TOKEN : (snapshot.appToken || process.env.SLACK_APP_TOKEN)
    const botToken = envOnly ? process.env.SLACK_BOT_TOKEN : (snapshot.botToken || process.env.SLACK_BOT_TOKEN)
    if (!appToken || !botToken) {
      setStatus("Missing Slack credentials")
      return
    }
    while (!signal.aborted) {
      try {
        const client = await localClient(signal)
        await runConnectionCycle({
          client,
          signal,
          setStatus,
          report,
          log,
          onBridgeChange: (next, previous) => {
            if (next) currentBridge = next
            else if (currentBridge === previous) currentBridge = undefined
          },
          createBridgeForIdentity: ({ identity, signal: botSignal, track }) => createBridge({
            store, config: snapshot, identity, client, signal: botSignal, report, track,
            call: (method, body, execution = botSignal) => slackApi(method, botToken, body, execution),
            download: (url, execution = botSignal, options) => slackDownload(url, botToken, execution, options),
            upload: (url, bytes, execution = botSignal) => slackUpload(url, bytes, execution),
          }),
          startSocket: ({ signal: active, status: updateStatus, onIdentity, handle }) => runSocket({
            appToken, botToken, signal: active, status: updateStatus, report, log, onIdentity, handle,
          }),
        })
      } catch (error) {
        if (!signal.aborted) {
          setStatus("Cannot connect to the OpenCode background service; retrying")
          log("warn", "OpenCode service connection failed; retrying", error)
        }
      }
      if (!signal.aborted) await delay(3000, undefined, { signal }).catch(() => {})
    }
  }

  function start() {
    if (!config.enabled) { setStatus("Disabled"); return }
    setStatus("Connecting")
    controller = new AbortController()
    running = connect(config, controller.signal).catch(err => report(err, "connect loop"))
  }
  const save = input => serialize("config", async () => {
    lifetime.signal.throwIfAborted()
    const next = validate(input, config, process.env)
    await localClient(lifetime.signal) // A separate `opencode --standalone` must not mutate the shared profile.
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
    if (formWorker || lifetime.signal.aborted || !store.forms().length) return
    const signal = lifetime.signal
    formWorker = (async () => {
      while (!signal.aborted && store.forms().length) {
        try {
          const client = await localClient(signal)
          for (const row of store.forms()) {
            if (signal.aborted) break
            let form
            try { form = await client.session.form.get({ sessionID: row.session, formID: row.id }, reqOpts()) }
            catch (e) {
              if (["SessionNotFoundError", "FormNotFoundError"].includes(e?._tag)) store.dropForm(row.id)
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
              finally { store.dropForm(row.id) }
              await client.session.synthetic({ sessionID: row.session, text }, reqOpts()).catch(err => report(err, "watchForms synthetic"))
            } else {
              store.dropForm(row.id)
            }
          }
        } catch (error) { if (!signal.aborted) report(error, "watchForms") }
        await delay(1200, undefined, { signal }).catch(() => {})
      }
    })().finally(() => { formWorker = undefined })
  }
  function configure(sessionID) {
    return trackInflight((async () => {
      lifetime.signal.throwIfAborted()
      const client = await localClient(lifetime.signal)
      let id = sessionID
      while (id) {
        if (store.thread(id)) throw new Error("Open settings in a separate local OpenCode session.")
        id = (await client.session.get({ sessionID: id }, reqOpts())).parentID
      }
      lifetime.signal.throwIfAborted()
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
      ] }, reqOpts())
      lifetime.signal.throwIfAborted()
      store.addForm(form.id, sessionID, revision)
      watchForms()
    })())
  }
  start()
  watchForms()
  return {
    store, settings, save, configure, refs: 0,
    canMove(sessionID) {
      lifetime.signal.throwIfAborted()
      const row = store.thread(sessionID)
      if (!row) throw new Error("Only available in Slack thread sessions.")
      if (!allows(config, row.owner, row.channel)) throw new Error("This Slack thread is no longer authorized.")
      return row
    },
    tool(name, args, context, authorize, authorizeFile) {
      return trackInflight((async () => {
        lifetime.signal.throwIfAborted()
        if (!currentBridge) throw new Error("No active Slack connection.")
        return currentBridge.tool(name, args, context, authorize, authorizeFile)
      })())
    },
    note(sessionID, text) {
      return trackInflight((async () => {
        lifetime.signal.throwIfAborted()
        if (!currentBridge) throw new Error("No active Slack connection.")
        await currentBridge.note(sessionID, text)
      })())
    },
    async close() {
      lifetime.abort()
      controller?.abort()
      await serialize("config", async () => {})
      await Promise.allSettled([running, formWorker, ...inflight])
      store.close()
    },
  }
}

export default Plugin.define({
  id: "slack-socket",
  async setup(ctx) {
    // Locations are loaded independently; one server process owns one Socket Mode listener.
    const slot = globalThis[registry] ??= { instance: null, closing: Promise.resolve() }
    while (!slot.instance) {
      await slot.closing
      if (!slot.instance) slot.instance = runtime()
    }
    const shared = slot.instance
    shared.refs++
    let released = false
    async function release() {
      if (released) return
      released = true
      if (--shared.refs === 0) {
        if (slot.instance === shared) slot.instance = null
        const closing = shared.close().catch(err => console.error("[slack-socket] Close failed:", formatError(err)))
        slot.closing = closing
        await closing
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
          shared.canMove(context.sessionID)
          const info = isAbsolute(directory) ? await stat(directory).catch(() => null) : null
          if (!info?.isDirectory()) throw new Error("Use an existing absolute project directory.")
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
