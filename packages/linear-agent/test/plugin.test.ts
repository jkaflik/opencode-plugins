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
