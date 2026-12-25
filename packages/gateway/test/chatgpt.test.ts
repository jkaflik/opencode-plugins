import { describe, expect, test } from "bun:test"
import {
  CODEX,
  config,
  type Credential,
  failure,
  harness,
  logs,
  OPENAI,
  refused,
  SECRETS,
  signIn,
  sse,
  started,
  upstream,
} from "./harness"

harness()

const ask = {
  model: "szybki",
  input: SECRETS.text,
  stream: true,
  store: true,
  max_output_tokens: 1000,
  reasoning: { effort: "low" },
}
const headers = { "x-opencode-session": "ses_affinity", "x-opencode-session-id": "ses_thread" }
const sent = { model: "gpt-fast", input: SECRETS.text, stream: true, store: false, reasoning: { effort: "low" } }

describe("both ChatGPT sign-ins get the request OpenCode itself would send", () => {
  for (const method of ["chatgpt-browser", "chatgpt-headless"])
    test(`${method}: the Codex backend`, async () => {
      const gateway = await started()
      gateway.openai.credential = signIn(method, { accountID: "acc_1" })
      expect((await gateway.send("admin", "/v1/responses", ask, { headers })).status).toBe(200)
      const [call] = upstream.calls
      expect(call.url).toBe(`${CODEX}/responses`)
      expect(call.json).toEqual(sent)
      const names = [
        "authorization",
        "chatgpt-account-id",
        "originator",
        "x-codex-beta-features",
        "session-id",
        "user-agent",
        "content-encoding",
        "thread-id",
        "x-opencode-session",
      ]
      expect(Object.fromEntries(names.map(name => [name, call.headers.get(name)]))).toEqual({
        authorization: `Bearer ${SECRETS.chatgpt}`,
        "chatgpt-account-id": "acc_1",
        originator: "opencode",
        "x-codex-beta-features": "remote_compaction_v2",
        "session-id": "ses_affinity",
        "user-agent": "opencode/test/1.2.3/cli",
        "content-encoding": "zstd",
        "thread-id": null,
        "x-opencode-session": null,
      })
    })

  test("token sharing: the OpenAI API", async () => {
    const gateway = await started()
    gateway.openai.credential = signIn("chatgpt-token-sharing", { accountID: "acc_1" })
    expect((await gateway.send("admin", "/v1/responses", ask, { headers })).status).toBe(200)
    const [call] = upstream.calls
    expect(call.url).toBe(`${OPENAI}/responses`)
    expect(call.json).toEqual(sent)
    const names = ["authorization", "session-id", "thread-id", "x-client-request-id", "content-encoding", "originator"]
    expect(Object.fromEntries(names.map(name => [name, call.headers.get(name)]))).toEqual({
      authorization: `Bearer ${SECRETS.chatgpt}`,
      "session-id": "ses_affinity",
      "thread-id": "ses_thread",
      "x-client-request-id": "ses_thread",
      "content-encoding": "zstd",
      originator: null,
    })
    expect(call.headers.get("chatgpt-account-id")).toBeNull()
  })

  test("a renewed token counts from the next request on", async () => {
    const gateway = await started()
    await gateway.send("admin", "/v1/responses", ask)
    gateway.openai.credential = { ...signIn("chatgpt-browser")!, access: "renewed" } as Credential
    await gateway.send("admin", "/v1/responses", ask)
    expect(upstream.calls.map(call => call.headers.get("authorization"))).toEqual([
      `Bearer ${SECRETS.chatgpt}`,
      "Bearer renewed",
    ])
  })
})

/** A model with no other source, so what the person sees comes from this one. */
const only = { ...ask, model: "prywatny" }

describe("without a working sign-in nothing is sent", () => {
  const NOT_CONNECTED = "Konto ChatGPT nie jest połączone. Daj znać administratorowi."
  const EXPIRED = "Połączenie z kontem ChatGPT wygasło. Daj znać administratorowi."

  test("nobody signed in", async () => {
    const gateway = await started()
    gateway.openai.connected = false
    const response = await gateway.send("admin", "/v1/responses", only)
    const { retry } = await refused(response, 503, "account_not_ready", NOT_CONNECTED)
    expect(retry).toBe(false)
    expect(upstream.calls).toHaveLength(0)
  })

  test("an OpenAI API key is never taken for the subscription", async () => {
    const gateway = await started()
    for (const credential of [
      { type: "key", key: SECRETS.chatgpt },
      { type: "env", name: "OPENAI_API_KEY" },
      signIn("some-other-method"),
      undefined,
    ]) {
      gateway.openai.credential = credential as Credential
      await refused(await gateway.send("admin", "/v1/responses", only), 503, "account_not_ready", NOT_CONNECTED)
    }
    expect(upstream.calls).toHaveLength(0)
  })

  test("the sign-in can't be renewed", async () => {
    const gateway = await started()
    gateway.openai.credential = new Error("Request failed: 400")
    await refused(await gateway.send("admin", "/v1/responses", only), 503, "account_not_ready", EXPIRED)
    expect(upstream.calls).toHaveLength(0)
    expect(logs.some(line => line.includes("the openai sign-in can't be renewed: Request failed: 400"))).toBe(true)
  })

  test("ChatGPT no longer accepts the token", async () => {
    const gateway = await started()
    upstream.reply = () => failure(401, { error: { code: "token_revoked", message: "Encountered invalidated oauth token" } })
    const { retry } = await refused(
      await gateway.send("admin", "/v1/responses", only),
      503,
      "account_not_ready",
      EXPIRED,
    )
    expect(retry).toBe(false)
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
  })
})

describe("what the subscription refuses", () => {
  const resets = () => Math.floor(Date.now() / 1000) + 3 * 24 * 3600
  const LIMIT = /^Wykorzystano limit konta ChatGPT\. Odnowi się \d+ \p{L}+ o \d\d:\d\d\.$/u
  const NO_TIME = "Wykorzystano limit konta ChatGPT. Spróbuj ponownie później."

  test("as an HTTP error of the Codex backend", async () => {
    const gateway = await started()
    upstream.reply = () =>
      failure(429, { error: { type: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resets() } })
    const { retry } = await refused(await gateway.send("admin", "/v1/responses", only), 429, "insufficient_quota", LIMIT)
    expect(retry).toBe(false)
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
    expect(logs.at(-1)).toMatch(/code=usage_limit_reached failed=chatgpt:429 refused=insufficient_quota status=429 ms=\d+$/)
  })

  test("as an HTTP error of token sharing, whatever its status", async () => {
    const gateway = await started()
    gateway.openai.credential = signIn("chatgpt-token-sharing")
    for (const status of [400, 403, 429, 500, 503])
      for (const kind of ["usage_limit_exceeded", "workplace_individual_usage_limit_exceeded"]) {
        upstream.reply = () => failure(status, { error: { code: `subscription_sharing_${kind}`, message: "Limit" } })
        await refused(await gateway.send("admin", "/v1/responses", only), 429, "insufficient_quota", NO_TIME)
      }
    expect(new Set(upstream.hosts())).toEqual(new Set(["api.openai.com"]))
  })

  test("for other reasons", async () => {
    const gateway = await started()
    gateway.openai.credential = signIn("chatgpt-token-sharing")
    const answers = {
      subscription_sharing_user_not_eligible: 503,
      subscription_sharing_invalid_user: 503,
      subscription_sharing_usage_unavailable: 503,
      subscription_sharing_user_unavailable: 503,
      subscription_sharing_unsupported_capability: 400,
      subscription_sharing_route_not_supported: 400,
      subscription_sharing_something_new: 400,
      chatpass_v2_scope_not_authorized: 503,
      chatpass_v2_invalid_authorization_context: 503,
    }
    for (const [code, status] of Object.entries(answers)) {
      upstream.reply = () => failure(500, { error: { code, message: "English text" } })
      const response = await gateway.send("admin", "/v1/responses", only)
      const body = await response.text()
      expect([code, response.status]).toEqual([code, status])
      expect(body).toMatch(/kont\p{L}+ ChatGPT/iu)
      // OpenCode swaps the message for its own English one when it finds the code anywhere in the body.
      expect(body).not.toContain(code)
      const temporary = code.endsWith("_unavailable")
      expect(response.headers.get("x-should-retry")).toBe(temporary ? null : "false")
    }
    expect(new Set(upstream.hosts())).toEqual(new Set(["api.openai.com"]))
  })

  test("inside a stream that already started", async () => {
    const gateway = await started()
    const delta = { type: "response.output_text.delta", delta: "Dzień dobry" }
    const code = "subscription_sharing_usage_limit_exceeded"
    const failed = {
      type: "response.failed",
      sequence_number: 9,
      response: { id: "resp_1", status: "failed", error: { code, message: "Limit" }, output: [SECRETS.text] },
    }
    upstream.reply = () => sse(delta, failed)
    const [first, second] = (await (await gateway.send("admin", "/v1/responses", only)).text()).trim().split("\n\n")
    expect(first).toBe(`data: ${JSON.stringify(delta)}`)
    expect(JSON.parse(second.replace("data: ", ""))).toEqual({
      type: "response.failed",
      sequence_number: 9,
      error: { type: "insufficient_quota", message: NO_TIME },
      response: {
        id: "resp_1",
        object: "response",
        status: "failed",
        error: { code: "insufficient_quota", message: NO_TIME },
      },
    })
    expect(logs.at(-1)).toContain(`code=${code} refused=insufficient_quota status=200`)

    const event = { type: "error", sequence_number: 2, error: { type: "usage_limit_reached", resets_at: resets() } }
    upstream.reply = () =>
      new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, { headers: { "content-type": "text/event-stream" } })
    const text = await (await gateway.send("admin", "/v1/responses", only)).text()
    expect(text).toStartWith("event: error\ndata: ")
    expect(text).toEndWith("}\n\n")
    const { error, ...rest } = JSON.parse(text.split("data: ")[1])
    expect(rest).toEqual({ type: "error", sequence_number: 2 })
    expect(error).toEqual({ type: "insufficient_quota", message: expect.stringMatching(LIMIT) })
  })

  test("other errors inside a stream stay as they are", async () => {
    const gateway = await started()
    const events = [
      { type: "error", code: "server_error", message: "Try again", sequence_number: 1 },
      { type: "response.failed", response: { error: { code: "rate_limit_exceeded", message: "Slow down" } } },
    ]
    upstream.reply = () => sse(...events)
    expect(await (await gateway.send("admin", "/v1/responses", only)).text()).toBe(await sse(...events).text())
  })
})

test("a faster kind of a model goes under the model's own name", async () => {
  const settings = config()
  settings.accounts.console = { ...settings.accounts.console, provider: "opencode" }
  const gateway = await started(settings)
  const fast = { providerID: "openai", id: "gpt-fast", modelID: "gpt-6.2-sol", body: { service_tier: "priority" } }
  gateway.catalog.available = [
    { ...fast, limit: { context: 1000, output: 100 }, capabilities: { tools: true, input: ["text"] }, variants: [{ id: "low" }] },
  ]
  await gateway.send("admin", "/v1/responses", ask, { headers })
  expect(upstream.calls[0].json).toEqual({ ...sent, model: "gpt-6.2-sol", service_tier: "priority" })

  // Nothing says that another provider calls it so, or that it takes the field.
  upstream.calls = []
  await gateway.send("family", "/v1/responses", ask, { headers })
  expect(upstream.calls[0].json).toEqual({ ...ask, model: "gpt-fast" })
})
