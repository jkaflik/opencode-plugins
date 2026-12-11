import { Plugin } from "@opencode/plugin"
import { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { mkdir, realpath } from "node:fs/promises"
import { join } from "node:path"
import { Inbox } from "./inbox"
import { publish, stableID } from "./linear"
import { createOAuthFlow, OAUTH_CALLBACK_PATH, resolveRedirectUri } from "./oauth"
import { readGrant, readToken, writeGrant } from "./token"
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

    const clientId = process.env.LINEAR_CLIENT_ID?.trim() || ""
    const clientSecret = process.env.LINEAR_CLIENT_SECRET?.trim() || ""
    const webhookSecret = process.env.LINEAR_WEBHOOK_SECRET?.trim() || ""
    const grantFile = process.env.LINEAR_GRANT_FILE?.trim() || ""
    const expectedOrg = process.env.LINEAR_ORGANIZATION_ID?.trim() || ""
    const redirectUri = resolveRedirectUri(process.env)

    let organizationId = expectedOrg
    let token: string | undefined

    async function notify(sessionID: string | undefined, text: string) {
      if (!sessionID) return
      try {
        await ctx.session.synthetic({ sessionID, text })
      } catch (err) {
        console.error("[linear-agent] failed to post session notice:", err instanceof Error ? err.message : err)
      }
    }

    const canStartServer = Boolean(clientId && webhookSecret && grantFile)
    if (!canStartServer) {
      if (ctx.command) {
        await ctx.command.transform(editor => editor.add({
          name: "linear-connect",
          description: "Connect or reconnect this agent's Linear OAuth app",
          execute: async ({ sessionID }) => {
            const missing = [
              !clientId && "LINEAR_CLIENT_ID",
              !clientSecret && "LINEAR_CLIENT_SECRET",
              !webhookSecret && "LINEAR_WEBHOOK_SECRET",
              !grantFile && "LINEAR_GRANT_FILE",
              !redirectUri && "LINEAR_PUBLIC_URL (or LINEAR_REDIRECT_URI)",
            ].filter(Boolean)
            const callbackHint = redirectUri ?? "<public-url>" + OAUTH_CALLBACK_PATH
            const webhookHint = redirectUri ? redirectUri.replace(/\/oauth\/callback$/, "") : "<public-url>/hooks/linear"
            await notify(
              sessionID,
              `Linear agent is not configured yet. Missing environment variables: ${missing.join(", ")}.\n` +
              `Configure them in the agent's secret, set the Linear OAuth app Callback URL to ${callbackHint} ` +
              `and Webhook URL to ${webhookHint}, then restart and run /linear-connect again.`,
            )
          },
        }))
      }
      return
    }

    const port = Number(process.env.LINEAR_WEBHOOK_PORT ?? 7941)
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid LINEAR_WEBHOOK_PORT")
    const stateDir = required("LINEAR_STATE_DIRECTORY")
    await mkdir(stateDir, { recursive: true, mode: 0o700 })

    if (existsSync(grantFile)) {
      const existing = await readGrant(grantFile)
      if (!organizationId && existing.organization_id) organizationId = existing.organization_id
      token = await readToken(grantFile, clientId)
    }

    await ctx.mcp.transform(editor => {
      if (token) {
        editor.set("linear-app", {
          type: "remote",
          url: "https://mcp.linear.app/mcp",
          oauth: false,
          headers: { Authorization: `Bearer ${token}` },
        })
      }
    })

    const installation = stableID(JSON.stringify([clientId, expectedOrg, directory]))
    const inbox = new Inbox(new Database(join(stateDir, `${installation}.sqlite`), { create: true }))
    const shutdown = new AbortController()

    async function dispatch(event: Delivery) {
      if (!token) throw new Error("Linear OAuth grant not configured yet")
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
      if (!token) return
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
      if (!token) return
      active ??= drain().finally(() => { active = undefined })
    }

    const oauth = redirectUri
      ? createOAuthFlow({
          clientId,
          clientSecret: clientSecret || undefined,
          redirectUri,
          scopes: process.env.LINEAR_OAUTH_SCOPES?.trim() || undefined,
          expectedOrganizationId: expectedOrg || undefined,
          onAuthorized: async ({ grant, organizationId: orgId, organizationName, viewerName, sessionID }) => {
            await writeGrant(grantFile, grant)
            organizationId = orgId
            token = grant.access_token
            await ctx.mcp.reload()
            wake()
            const who = viewerName ? ` as ${viewerName}` : ""
            const orgLabel = organizationName ? `${organizationName} (${orgId})` : orgId
            await notify(
              sessionID,
              `Linear OAuth connected for workspace ${orgLabel}${who}. ` +
              `Grant saved to ${grantFile} and \`linear-app\` MCP is active.`,
            )
          },
          onFailed: async (sessionID, message) => {
            await notify(sessionID, message)
          },
        })
      : undefined

    try {
      if (ctx.command) {
        await ctx.command.transform(editor => editor.add({
          name: "linear-connect",
          description: "Connect or reconnect this agent's Linear OAuth app",
          execute: async ({ sessionID, prompt }) => {
            if (!oauth || !redirectUri) {
              await notify(
                sessionID,
                "Cannot start Linear OAuth: set LINEAR_PUBLIC_URL or LINEAR_REDIRECT_URI on the agent.",
              )
              return
            }
            const updateScopes = /\bupdate\b/i.test(prompt?.text ?? "")
            const { url } = oauth.start(sessionID, { updateScopes })
            const webhookUrl = redirectUri.replace(/\/oauth\/callback$/, "")
            const status = token
              ? `Currently connected (workspace: ${organizationId || "unknown"}). Opening the link will refresh the installation grant.`
              : "Not connected yet."
            await notify(
              sessionID,
              `Linear OAuth (${status})\n\n` +
              `1. Ensure your Linear OAuth app has:\n` +
              `   - Callback URL: ${redirectUri}\n` +
              `   - Webhook URL: ${webhookUrl}\n` +
              `2. Open this link in your browser (valid for 10 minutes):\n${url}`,
            )
          },
        }))
      }

      await ctx.tool.transform(editor => {
        for (const [name, type, description] of [
          ["linear_session_ask", "elicitation", "Ask the user a blocking question in the current Linear conversation, then end the turn."],
          ["linear_session_complete", "response", "Send the final result and verification to the current Linear conversation."],
        ] as const) {
          editor.add({
            name, description, options: { codemode: false },
            input: { type: "object", properties: { body: { type: "string", minLength: 1 } }, required: ["body"], additionalProperties: false },
            execute: async (input, call) => {
              if (!token) throw new Error("Linear OAuth grant not configured yet")
              const thread = inbox.thread(call.sessionID)
              if (!thread || inbox.stopped(thread)) throw new Error("No active Linear conversation for this session")
              await publish(token, thread, type, (input as { body: string }).body, `${call.messageID}:${call.id}`, call.signal)
              return { content: "Delivered to Linear." }
            },
          })
        }
      })

      const server = Bun.serve({
        hostname: process.env.LINEAR_WEBHOOK_HOST || "127.0.0.1",
        port,
        maxRequestBodySize: 1024 * 1024,
        idleTimeout: 5,
        fetch: async (request: Request) => {
          if (oauth) {
            const oauthRes = await oauth.handleCallback(request)
            if (oauthRes) return oauthRes
          }
          if (!organizationId) {
            const pathname = new URL(request.url).pathname
            if (pathname === "/hooks/linear") {
              if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
              return new Response("Linear OAuth not connected yet", { status: 503 })
            }
            return new Response(null, { status: 404 })
          }
          return receiver({ client: clientId, organization: organizationId, secret: webhookSecret }, event => {
            inbox.add(event)
            wake()
          })(request)
        },
        error: () => new Response(null, { status: 503 }),
      })

      let rotating: Promise<void> | undefined
      let reloadPending = false
      async function refresh() {
        if (!existsSync(grantFile)) return
        const updated = await readToken(grantFile, clientId)
        if (shutdown.signal.aborted) return
        if (!organizationId) {
          const grant = await readGrant(grantFile)
          if (grant.organization_id) organizationId = grant.organization_id
        }
        reloadPending ||= updated !== token
        token = updated
        if (!reloadPending) return
        await ctx.mcp.reload()
        reloadPending = false
        wake()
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
