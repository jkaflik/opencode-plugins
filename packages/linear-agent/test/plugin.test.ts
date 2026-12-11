import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Plugin } from "@opencode/plugin"
import plugin from "../src/index"
import { receiver } from "../src/webhook"

const config = { secret: "test-secret", organization: "org", client: "app" }
const created = {
  type: "AgentSessionEvent", action: "created", agentSession: { id: "thread" }, promptContext: "Review this issue",
  organizationId: "org", oauthClientId: "app",
}

function signed(payload: object, url = "http://localhost/hooks/linear", secret = config.secret) {
  const body = JSON.stringify({ webhookTimestamp: Date.now(), ...payload })
  return new Request(url, { method: "POST", body, headers: {
    "linear-signature": createHmac("sha256", secret).update(body).digest("hex"),
  } })
}

test("only signed, fresh events for this installation are admitted", async () => {
  const accepted: unknown[] = []
  const handle = receiver(config, event => accepted.push(event))
  for (const [request, status] of [
    [signed(created, undefined, "wrong"), 401],
    [signed({ ...created, webhookTimestamp: Date.now() - 70_000 }), 401],
    [signed({ ...created, organizationId: "elsewhere" }), 403],
    [signed({ ...created, oauthClientId: "different-app" }), 403],
    [signed({ ...created, promptContext: "" }), 400],
    [signed(created, "http://localhost/api/session"), 404],
  ] as const) expect((await handle(request)).status).toBe(status)
  expect(accepted).toHaveLength(0)
})

test("follow-up before create, concurrent redelivery, scoped replies, and stop", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-plugin-"))
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  const url = `http://127.0.0.1:${port}/hooks/linear`
  const env = {
    LINEAR_AGENT_DIRECTORY: root, LINEAR_STATE_DIRECTORY: root, LINEAR_WEBHOOK_PORT: String(port),
    LINEAR_GRANT_FILE: join(root, "token"), LINEAR_WEBHOOK_SECRET: config.secret,
    LINEAR_CLIENT_ID: config.client, LINEAR_ORGANIZATION_ID: config.organization,
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const originalFetch = globalThis.fetch
  const sent: { agentSessionId: string; content: { type: string } }[] = []
  const sessions: string[] = [], prompts: string[] = [], interrupts: string[] = []
  const tools = new Map<string, { execute: (input: object, context: object) => Promise<unknown> }>()
  let cleanup: Plugin.Cleanup | void = undefined
  try {
    await writeFile(env.LINEAR_GRANT_FILE, JSON.stringify({ access_token: "fixture" }))
    globalThis.fetch = Object.assign(async (target: RequestInfo | URL, init?: RequestInit) => {
      if (target !== "https://api.linear.app/graphql") throw new Error("Unexpected network request")
      expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture")
      sent.push(JSON.parse(String(init?.body)).variables.input)
      return Response.json({ data: { agentActivityCreate: { success: true } } })
    }, { preconnect: originalFetch.preconnect }) as typeof fetch

    const ctx = {
      location: { directory: root },
      mcp: { transform(fn: Function) { fn({ set: (name: string, value: any) => {
        expect(name).toBe("linear-app")
        expect(value.headers.Authorization).toBe("Bearer fixture")
      } }) } },
      tool: { transform(fn: Function) { fn({ add: (tool: any) => tools.set(tool.name, tool) }) } },
      session: {
        create: async ({ id }: { id: string }) => sessions.push(id),
        instructions: { entry: { put: async () => {} } },
        prompt: async ({ text }: { text: string }) => prompts.push(text),
        interrupt: async ({ sessionID }: { sessionID: string }) => interrupts.push(sessionID),
      },
    }
    cleanup = await plugin.setup(ctx as unknown as Plugin.Context)
    const followup = { ...created, action: "prompted", agentActivity: { id: "next", content: { body: "More detail" } } }
    const post = async (payload: object) => expect((await originalFetch(signed(payload, url))).status).toBe(200)
    await post(followup)
    await Promise.all([post(created), post(created), post(followup)])
    await until(() => prompts.length === 2)
    expect(prompts).toEqual(["Review this issue", "More detail"])
    expect(sessions).toHaveLength(1)
    const call = { sessionID: sessions[0], messageID: "msg_1", id: "call_1", signal: new AbortController().signal }
    await expect(tools.get("linear_session_ask")!.execute({ body: "Which repo?" }, { ...call, sessionID: "unrelated" })).rejects.toThrow()
    await tools.get("linear_session_ask")!.execute({ body: "Which repo?" }, call)
    await tools.get("linear_session_complete")!.execute({ body: "Done." }, { ...call, id: "call_2" })
    expect(sent.map(a => [a.agentSessionId, a.content.type])).toEqual([["thread", "thought"], ["thread", "elicitation"], ["thread", "response"]])
    await post({ ...followup, agentActivity: { id: "halt", signal: "stop" } })
    await until(() => interrupts.length === 1)
    expect(interrupts).toEqual(sessions)
    await expect(tools.get("linear_session_complete")!.execute({ body: "Late result" }, call)).rejects.toThrow()
  } finally {
    if (cleanup) await cleanup()
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true })
  }
})

async function until(predicate: () => boolean) {
  for (let i = 0; i < 100 && !predicate(); i++) await Bun.sleep(20)
  expect(predicate()).toBe(true)
}

test("/linear-connect runs OAuth PKCE flow, persists grant.json (0600), reloads MCP, and activates webhooks", async () => {
  const root = await mkdtemp(join(tmpdir(), "linear-oauth-"))
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  const publicUrl = `http://127.0.0.1:${port}`
  const grantPath = join(root, "state", "grant.json")
  const env = {
    LINEAR_AGENT_DIRECTORY: root,
    LINEAR_STATE_DIRECTORY: join(root, "state"),
    LINEAR_WEBHOOK_PORT: String(port),
    LINEAR_GRANT_FILE: grantPath,
    LINEAR_WEBHOOK_SECRET: config.secret,
    LINEAR_CLIENT_ID: config.client,
    LINEAR_CLIENT_SECRET: "client-secret-1",
    LINEAR_PUBLIC_URL: publicUrl,
    LINEAR_ORGANIZATION_ID: "",
  }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]))
  Object.assign(process.env, env)
  const originalFetch = globalThis.fetch
  const commands = new Map<string, { execute: (input: any) => Promise<void> }>()
  const notices: { sessionID: string; text: string }[] = []
  let mcpConfig: Record<string, any> = {}
  let mcpTransformFn: ((editor: any) => void) | undefined
  let reloadCount = 0
  let cleanup: Plugin.Cleanup | void = undefined
  let capturedVerifier = ""

  try {
    globalThis.fetch = Object.assign(async (target: RequestInfo | URL, init?: RequestInit) => {
      if (target === "https://api.linear.app/oauth/token") {
        const body = new URLSearchParams(String(init?.body))
        expect(body.get("grant_type")).toBe("authorization_code")
        expect(body.get("code")).toBe("auth-code-123")
        expect(body.get("client_id")).toBe(config.client)
        expect(body.get("client_secret")).toBe("client-secret-1")
        expect(body.get("redirect_uri")).toBe(`${publicUrl}/hooks/linear/oauth/callback`)
        capturedVerifier = body.get("code_verifier") || ""
        expect(capturedVerifier.length).toBeGreaterThan(20)
        return Response.json({
          access_token: "fresh-access-token",
          refresh_token: "fresh-refresh-token",
          expires_in: 86400,
        })
      }
      if (target === "https://api.linear.app/graphql") {
        expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fresh-access-token")
        const parsed = JSON.parse(String(init?.body))
        if (String(parsed.query).includes("organization")) {
          return Response.json({
            data: {
              organization: { id: "org-discovered", name: "Kaflik" },
              viewer: { id: "app-1", name: "Czujna Jola" },
            },
          })
        }
        return Response.json({ data: { agentActivityCreate: { success: true } } })
      }
      throw new Error(`Unexpected network request: ${String(target)}`)
    }, { preconnect: originalFetch.preconnect }) as typeof fetch

    const ctx = {
      location: { directory: root },
      command: { transform(fn: Function) { fn({ add: (cmd: any) => commands.set(cmd.name, cmd) }) } },
      mcp: {
        transform(fn: (editor: any) => void) {
          mcpTransformFn = fn
          mcpConfig = {}
          fn({ set: (name: string, value: any) => { mcpConfig[name] = value } })
        },
        async reload() {
          reloadCount++
          mcpConfig = {}
          mcpTransformFn?.({ set: (name: string, value: any) => { mcpConfig[name] = value } })
        },
      },
      tool: { transform() {} },
      session: {
        synthetic: async (msg: { sessionID: string; text: string }) => { notices.push(msg) },
        create: async () => {},
        instructions: { entry: { put: async () => {} } },
        prompt: async () => {},
        interrupt: async () => {},
      },
    }

    // Boot without grant.json: server starts, no linear-app MCP yet, webhook returns 503 until org is known.
    cleanup = await plugin.setup(ctx as unknown as Plugin.Context)
    expect(mcpConfig["linear-app"]).toBeUndefined()
    expect((await originalFetch(signed(created, `${publicUrl}/hooks/linear`))).status).toBe(503)

    // Invalid state is rejected (CSRF protection).
    expect((await originalFetch(`${publicUrl}/hooks/linear/oauth/callback?code=x&state=bogus`)).status).toBe(400)

    // Trigger /linear-connect command.
    const cmd = commands.get("linear-connect")
    expect(cmd).toBeDefined()
    await cmd!.execute({ sessionID: "ses_1", prompt: { text: "/linear-connect" }, delivery: "steer" })
    expect(notices).toHaveLength(1)
    const match = notices[0]!.text.match(/https:\/\/linear\.app\/oauth\/authorize\S+/)
    expect(match).not.toBeNull()
    const authUrl = new URL(match![0])
    expect(authUrl.searchParams.get("actor")).toBe("app")
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256")
    expect(authUrl.searchParams.get("redirect_uri")).toBe(`${publicUrl}/hooks/linear/oauth/callback`)
    const state = authUrl.searchParams.get("state")!

    // Complete OAuth callback.
    const cbRes = await originalFetch(`${publicUrl}/hooks/linear/oauth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`)
    expect(cbRes.status).toBe(200)
    expect(cbRes.headers.get("cache-control")).toBe("no-store")
    expect(await cbRes.text()).toContain("Linear connected")

    // Replaying the same state fails (single-use).
    expect((await originalFetch(`${publicUrl}/hooks/linear/oauth/callback?code=auth-code-123&state=${encodeURIComponent(state)}`)).status).toBe(400)

    // Verify grant.json persisted atomically with mode 0600, MCP reloaded, and session notified.
    const { stat, readFile } = await import("node:fs/promises")
    expect((await stat(grantPath)).mode & 0o777).toBe(0o600)
    const saved = JSON.parse(await readFile(grantPath, "utf8"))
    expect(saved.access_token).toBe("fresh-access-token")
    expect(saved.refresh_token).toBe("fresh-refresh-token")
    expect(saved.organization_id).toBe("org-discovered")
    expect(reloadCount).toBe(1)
    expect(mcpConfig["linear-app"]?.headers?.Authorization).toBe("Bearer fresh-access-token")
    expect(notices).toHaveLength(2)
    expect(notices[1]!.text).toContain("Kaflik")

    // Webhook now accepts events for the discovered organization ID.
    const webhookRes = await originalFetch(signed({ ...created, organizationId: "org-discovered" }, `${publicUrl}/hooks/linear`))
    expect(webhookRes.status).toBe(200)
  } finally {
    if (cleanup) await cleanup()
    globalThis.fetch = originalFetch
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await rm(root, { recursive: true })
  }
})

test("OAuth callback rejects mismatched LINEAR_ORGANIZATION_ID without saving grant", async () => {
  const { createOAuthFlow } = await import("../src/oauth")
  const originalFetch = globalThis.fetch
  let saved = false
  try {
    globalThis.fetch = Object.assign(async (target: RequestInfo | URL) => {
      if (target === "https://api.linear.app/oauth/token") {
        return Response.json({ access_token: "tok", refresh_token: "ref", expires_in: 3600 })
      }
      if (target === "https://api.linear.app/graphql") {
        return Response.json({ data: { organization: { id: "wrong-org", name: "Other" } } })
      }
      throw new Error(`Unexpected fetch: ${String(target)}`)
    }, { preconnect: originalFetch.preconnect }) as typeof fetch

    const flow = createOAuthFlow({
      clientId: "app",
      clientSecret: "sec",
      redirectUri: "https://example.test/hooks/linear/oauth/callback",
      expectedOrganizationId: "expected-org",
      onAuthorized: async () => { saved = true },
    })
    const { state } = flow.start("ses_1")
    const res = await flow.handleCallback(
      new Request(`https://example.test/hooks/linear/oauth/callback?code=c1&state=${encodeURIComponent(state)}`),
    )
    expect(res?.status).toBe(403)
    expect(saved).toBe(false)
  } finally {
    globalThis.fetch = originalFetch
  }
})
