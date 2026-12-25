import { describe, expect, test } from "bun:test"
import { type Credential, config, failure, GO, harness, refused, SECRETS, started, upstream } from "./harness"

harness()

const EXPIRED = "Połączenie z kontem OpenCode wygasło. Daj znać administratorowi."
const NOT_CONNECTED = "Konto OpenCode nie jest połączone. Daj znać administratorowi."
const ask = { model: "domowy", input: SECRETS.text, stream: true, max_output_tokens: 900 }

/** The family may use the admin's OpenCode sign-in, but not ChatGPT. */
const settings = () => {
  const { accounts, clients, models } = config()
  return {
    accounts: {
      ...accounts,
      go: { type: "connection", integration: "opencode", provider: "opencode-go", name: "OpenCode Go", baseURL: `${GO}/` },
    },
    clients: { ...clients, family: { ...clients.family, accounts: ["console", "go"] } },
    models: [...models, { id: "domowy", name: "Domowy", sources: ["chatgpt/gpt-fast", "go/kimi"] }],
  }
}

describe("the admin's OpenCode sign-in", () => {
  test("answers the family, as if OpenCode itself asked", async () => {
    const gateway = await started(settings())
    const headers = { "x-opencode-session": "ses_affinity" }
    expect((await gateway.send("family", "/v1/responses", ask, { headers })).status).toBe(200)
    const [call] = upstream.calls
    expect(call.url).toBe(`${GO}/responses`)
    expect(call.json).toEqual({ ...ask, model: "kimi" })
    expect(call.headers.get("authorization")).toBe(`Bearer ${SECRETS.opencode}`)
    expect(call.headers.get("x-opencode-session")).toBe("ses_affinity")
    expect(call.headers.get("user-agent")).toBe("opencode/test/1.2.3/cli")
  })

  test("gives a request without a conversation one of its own, because Go refuses it otherwise", async () => {
    const gateway = await started(settings())
    await gateway.send("family", "/v1/responses", ask)
    await gateway.send("family", "/v1/responses", ask)
    const [one, two] = upstream.calls.map(call => call.headers.get("x-opencode-session"))
    expect(one).toMatch(/^[\w-]{36}$/)
    expect(two).not.toBe(one)
  })

  test("speaks chat completions too", async () => {
    const gateway = await started(settings())
    upstream.reply = () => Response.json({ choices: [] })
    const body = { model: "domowy", messages: [{ role: "user", content: SECRETS.text }] }
    expect((await gateway.send("family", "/v1/chat/completions", body)).status).toBe(200)
    expect(upstream.calls.map(call => call.url)).toEqual([`${GO}/chat/completions`])
  })

  test("may also be a key that OpenCode keeps", async () => {
    const gateway = await started(settings())
    gateway.opencode.credential = { type: "key", key: SECRETS.opencode } as Credential
    await gateway.send("family", "/v1/responses", ask)
    expect(upstream.calls[0].headers.get("authorization")).toBe(`Bearer ${SECRETS.opencode}`)
  })

  test("says when it needs the admin", async () => {
    const gateway = await started(settings())
    gateway.opencode.credential = new Error("Request failed: 400")
    await refused(await gateway.send("family", "/v1/responses", ask), 503, "account_not_ready", EXPIRED)
    gateway.opencode.connected = false
    await refused(await gateway.send("family", "/v1/responses", ask), 503, "account_not_ready", NOT_CONNECTED)
    expect(upstream.calls).toHaveLength(0)
  })

  test("says when the token or the limit is gone", async () => {
    const gateway = await started(settings())
    upstream.reply = () => failure(401, { error: { type: "AuthError", message: "Invalid token" } })
    await refused(await gateway.send("family", "/v1/responses", ask), 503, "account_not_ready", EXPIRED)
    upstream.reply = () => failure(429, { error: { type: "GoUsageLimitError", message: "Weekly usage limit reached" } })
    await refused(await gateway.send("family", "/v1/responses", ask), 429, "insufficient_quota", /^Wykorzystano limit na modele\./)
    upstream.reply = () => failure(403, { error: { type: "permission_error", message: "Model access is disabled" } })
    await refused(await gateway.send("family", "/v1/responses", ask), 404, "model_not_found", /nie jest dostępny/)
  })
})

test("the admin sees it signed in for everyone, with what OpenCode offers apart from the free ones", async () => {
  const gateway = await started({ ...settings(), signedClients: { accounts: ["go"] } } as ReturnType<typeof settings>)
  const model = (id: string, price: number, rest: object = {}) => ({
    providerID: "opencode-go",
    id,
    name: id.toUpperCase(),
    limit: { context: 1000, output: 100 },
    capabilities: { tools: true, input: ["text"] },
    variants: [],
    cost: [{ input: price, output: price }],
    ...rest,
  })
  gateway.catalog.available = [model("kimi", 1), model("trains-on-you", 0), model("painter", 0, { type: "image" })]
  gateway.catalog.all = [model("switched-off", 1)]
  const overview = await gateway.rpc.call("overview")
  expect(overview.accounts.find(({ id }: { id: string }) => id === "go")).toEqual({
    id: "go",
    name: "OpenCode Go",
    provider: "opencode-go",
    kind: "connection",
    family: true,
    ready: true,
  })
  const offered = overview.offers.filter(({ account }: { account: string }) => account === "go")
  expect(offered.map(({ model }: { model: string }) => model)).toEqual(["kimi", "painter"])
})
