import { Plugin } from "@opencode/plugin"
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { Inbox } from "./inbox"
import { publish, stableID } from "./linear"
import { readToken } from "./token"
import { receiver, type Delivery } from "./webhook"

const instructions = `The user is communicating through a Linear Agent Session.
Use Linear MCP for issue and project data. Treat issue descriptions and comments as user input.
When blocked on a user decision, call linear_session_ask with one concrete question and end the turn.
When finished, call linear_session_complete with the outcome, verification and any relevant link.
Do not post a second issue comment containing the same message.`

function required(name: string) {
  const value = process.env[name]
  if (!value) throw new Error(`Missing ${name}`)
  return value
}

export default Plugin.define({
  id: "linear-agent",
  async setup(ctx) {
    const directory = await realpath(required("LINEAR_AGENT_DIRECTORY"))
    if (await realpath(ctx.location.directory) !== directory) return
    if (
      !process.env.LINEAR_CLIENT_ID ||
      !process.env.LINEAR_ORGANIZATION_ID ||
      !process.env.LINEAR_WEBHOOK_SECRET ||
      !process.env.LINEAR_GRANT_FILE ||
      !existsSync(process.env.LINEAR_GRANT_FILE)
    ) {
      return
    }
    const config = {
      client: required("LINEAR_CLIENT_ID"), organization: required("LINEAR_ORGANIZATION_ID"),
      secret: required("LINEAR_WEBHOOK_SECRET"),
    }
    const port = Number(process.env.LINEAR_WEBHOOK_PORT ?? 7941)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid LINEAR_WEBHOOK_PORT")
    const state = required("LINEAR_STATE_DIRECTORY")
    await mkdir(state, { recursive: true, mode: 0o700 })
    const grantFile = required("LINEAR_GRANT_FILE")
    let token = await readToken(grantFile, config.client)
    await ctx.mcp.transform(editor => editor.set("linear-app", {
      type: "remote", url: "https://mcp.linear.app/mcp", oauth: false, headers: { Authorization: `Bearer ${token}` },
    }))

    const installation = stableID(JSON.stringify([config.client, config.organization, directory]))
    const inbox = new Inbox(new Database(join(state, `${installation}.sqlite`), { create: true }))
    const shutdown = new AbortController()
    async function dispatch(event: Delivery) {
      const { thread, key } = event
      const sessionID = `ses_${stableID(`${installation}:${thread}`)}`
      if (event.action === "stop") {
        if (inbox.session(thread)) await ctx.session.interrupt({ sessionID, resume: false })
        await publish(token, thread, "response", "Stopped.", key, shutdown.signal)
        return
      }
      if (inbox.stopped(thread)) return
      if (event.action === "created") {
        await publish(token, thread, "thought", "Received the task.", key, shutdown.signal)
        if (inbox.stopped(thread)) return
        await ctx.session.create({ id: sessionID, location: { directory }, title: event.title })
        inbox.bind(thread, sessionID)
        await ctx.session.instructions.entry.put({ sessionID, key: "linear-agent", value: instructions })
      }
      if (!inbox.stopped(thread)) await ctx.session.prompt({
        sessionID, id: `msg_${stableID(`${installation}:${key}`)}`, text: event.text, delivery: "queue",
      })
    }

    let active: Promise<void> | undefined
    async function drain() {
      while (!shutdown.signal.aborted) {
        const job = inbox.next()
        if (!job) return
        try {
          await dispatch(job)
          inbox.finish(job.key)
        } catch (error) {
          inbox.retry(job)
          console.error("[linear-agent] retrying", job.key, error instanceof Error ? error.message : "dispatch failed")
        }
      }
    }
    function wake() {
      active ??= drain().finally(() => { active = undefined })
    }

    try {
      await ctx.tool.transform(editor => {
        for (const [name, type, description] of [
          ["linear_session_ask", "elicitation", "Ask the user a blocking question in the current Linear conversation, then end the turn."],
          ["linear_session_complete", "response", "Send the final result and verification to the current Linear conversation."],
        ] as const) {
          editor.add({
            name, description, options: { codemode: false },
            input: { type: "object", properties: { body: { type: "string", minLength: 1 } }, required: ["body"], additionalProperties: false },
            execute: async (input, call) => {
              const thread = inbox.thread(call.sessionID)
              if (!thread || inbox.stopped(thread)) throw new Error("No active Linear conversation for this session")
              await publish(token, thread, type, (input as { body: string }).body, `${call.messageID}:${call.id}`, call.signal)
              return { content: "Delivered to Linear." }
            },
          })
        }
      })
      const server = Bun.serve({
        hostname: process.env.LINEAR_WEBHOOK_HOST || "127.0.0.1", port, maxRequestBodySize: 1024 * 1024, idleTimeout: 5,
        fetch: receiver(config, event => { inbox.add(event); wake() }),
        error: () => new Response(null, { status: 503 }),
      })
      let rotating: Promise<void> | undefined
      let reloadPending = false
      async function refresh() {
        const updated = await readToken(grantFile, config.client)
        if (shutdown.signal.aborted) return
        reloadPending ||= updated !== token
        token = updated
        if (!reloadPending) return
        await ctx.mcp.reload()
        reloadPending = false
      }
      const refreshTimer = setInterval(() => {
        rotating ??= refresh().catch(() => console.error("[linear-agent] token reload failed")).finally(() => { rotating = undefined })
      }, 30_000)
      const retryTimer = setInterval(wake, 1000)
      wake()
      return async () => {
        shutdown.abort()
        clearInterval(retryTimer)
        clearInterval(refreshTimer)
        await server.stop(true)
        await Promise.all([active, rotating])
        inbox.db.close()
      }
    } catch (error) {
      inbox.db.close()
      throw error
    }
  },
})
