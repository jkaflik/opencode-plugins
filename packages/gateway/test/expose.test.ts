import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { sealOf } from "../src/fit"
import { CODEX, config, CONSOLE, failure, GO, harness, logs, refused, SECRETS, sse, started, upstream } from "./harness"

harness()

const NO_MODEL = "Ten model nie jest dostępny. Wybierz inny z listy."
const NOT_CONNECTED = "Konto OpenCode nie jest połączone. Daj znać administratorowi."
const ask = { model: "kimi", input: SECRETS.text, stream: true }

const info = (id: string, more: object = {}) => ({
  providerID: "opencode-go",
  id,
  name: id.toUpperCase(),
  type: "chat",
  status: "active",
  limit: { context: 200_000, output: 32_000 },
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  variants: [{ id: "low" }, { id: "high" }],
  cost: [{ input: 1, output: 2 }],
  ...more,
})

/** Only "go" is exposed. The family and signed clients may use it, and the client "admin" may not. */
const settings = (more: object = {}) => {
  const { accounts, clients, models } = config()
  return {
    accounts: {
      ...accounts,
      go: { type: "connection", integration: "opencode", provider: "opencode-go", name: "OpenCode Go", baseURL: GO, expose: true, ...more },
    } as Record<string, object>,
    clients: { ...clients, family: { ...clients.family, accounts: ["console", "go"] } },
    signedClients: { accounts: ["go"] },
    models,
  }
}

async function exposing(value: object = settings()) {
  const gateway = await started(value as ReturnType<typeof config>)
  gateway.catalog.available = [
    info("kimi"),
    info("glm", { name: undefined, variants: [], capabilities: { tools: true, input: ["text"] } }),
    info("painter", { type: "image", cost: [] }),
    info("trains-on-you", { cost: [{ input: 0, output: 0 }] }),
    info("old", { status: "deprecated" }),
    info("judge", { type: "decision" }),
    info("gpt-fast", { providerID: "openai" }),
    info("claude", { providerID: "opencode" }),
  ]
  await writeFile(join(gateway.keysDirectory, "clients.secret"), SECRETS.signing)
  const signed = `ola.${createHmac("sha256", SECRETS.signing).update("ola").digest("hex")}`
  const owner = await readFile(join(gateway.stateDirectory, "keys", "owner.key"), "utf8")
  const as = (key: string) => ({ headers: { authorization: `Bearer ${key}` } })
  const providers = async (key: string) => {
    const response = await gateway.send(undefined, "/v1/home", undefined, as(key))
    expect(response.status).toBe(200)
    return ((await response.json()) as { providers?: any[] }).providers
  }
  const restrict = (clientAccounts: object) =>
    writeFile(join(gateway.stateDirectory, "settings.json"), JSON.stringify({ models: config().models, clientAccounts }))
  return { ...gateway, signed, owner, as, providers, restrict }
}

describe("what an instance hears of exposed accounts", () => {
  test("all their models, for listed and signed clients, without free and deprecated ones", async () => {
    const gateway = await exposing()
    const can = { context: 200_000, output: 32_000, reads: ["text", "image"], tools: true, efforts: ["low", "high"] }
    const expected = [
      {
        account: "go",
        id: "opencode-go",
        name: "OpenCode Go",
        models: [
          { id: "kimi", name: "KIMI", type: "chat", can },
          { id: "glm", name: "glm", type: "chat", can: { ...can, reads: ["text"], efforts: [] } },
          { id: "painter", name: "PAINTER", type: "image", can },
        ],
      },
    ]
    expect(await gateway.providers(SECRETS.family)).toEqual(expected)
    expect(await gateway.providers(gateway.signed)).toEqual(expected)
  })

  test("nothing for the owner, who has the real provider", async () => {
    const gateway = await exposing()
    expect(await gateway.providers(gateway.owner)).toBeUndefined()
  })

  test("nothing without the exposure, or without models", async () => {
    for (const expose of [false, undefined]) {
      const gateway = await exposing(settings({ expose }))
      expect(await gateway.providers(SECRETS.family)).toBeUndefined()
    }
    const gateway = await exposing()
    gateway.catalog.available = [info("old", { status: "deprecated" })]
    expect(await gateway.providers(SECRETS.family)).toBeUndefined()
  })

  test("nothing for a client that may not use the account", async () => {
    const gateway = await exposing()
    // The config doesn't let the admin's client use Go.
    expect(await gateway.providers(SECRETS.admin)).toBeUndefined()
    await gateway.restrict({ family: ["console"], ola: [], admin: ["go"] })
    expect(await gateway.providers(SECRETS.family)).toBeUndefined()
    expect(await gateway.providers(gateway.signed)).toBeUndefined()
    expect(await gateway.providers(SECRETS.admin)).toHaveLength(1)

    const other = await exposing({ ...settings(), accounts: { ...settings().accounts, free: { type: "direct" } }, signedClients: { accounts: ["free"] } })
    expect(await other.providers(other.signed)).toBeUndefined()
  })

  test("nothing until the account is ready", async () => {
    const gateway = await exposing()
    gateway.opencode.connected = false
    expect(await gateway.providers(SECRETS.family)).toBeUndefined()
    gateway.opencode.connected = true
    expect(await gateway.providers(SECRETS.family)).toHaveLength(1)
  })

  test("a model once, though the catalog holds it twice", async () => {
    const value = settings()
    value.accounts.console = { type: "key", baseURL: CONSOLE, provider: "openai", expose: true }
    const gateway = await exposing(value)
    gateway.catalog.available = [info("gpt-fast", { providerID: "openai", name: "Own" })]
    gateway.catalog.all = [info("gpt-fast", { providerID: "openai", name: "Other" })]
    const [{ account, models }] = (await gateway.providers(SECRETS.family))!
    expect(account).toBe("console")
    expect(models.map((model: { name: string }) => model.name)).toEqual(["Own"])
  })
})

describe("the list of an exposed account", () => {
  const list = "/v1/accounts/go/models"

  test("has the shape of the usual one", async () => {
    const gateway = await exposing()
    const response = await gateway.send("family", list)
    expect(response.status).toBe(200)
    const { object, data } = (await response.json()) as { object: string; data: { id: string }[] }
    expect(object).toBe("list")
    expect(data.map(({ id }) => id)).toEqual(["kimi", "glm", "painter"])
    expect(data[0]).toEqual({
      id: "kimi",
      object: "model",
      created: 0,
      owned_by: "gateway",
      name: "KIMI",
      context_length: 200_000,
      max_output_tokens: 32_000,
      architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] },
      supported_parameters: ["tools", "reasoning"],
      reasoning: { supported_efforts: ["low", "high"] },
    } as object as { id: string })
    expect(data[2]).toMatchObject({ architecture: { output_modalities: ["image"] } })

    // The usual one still has only the names from the settings.
    const usual = (await (await gateway.send("family", "/v1/models")).json()) as { data: { id: string }[] }
    expect(usual.data.map(({ id }) => id)).toEqual(["szybki", "obrazki"])
  })

  test("is refused to whoever can't use the account", async () => {
    const gateway = await exposing()
    await refused(await gateway.send("admin", list), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send(undefined, list), 401, "invalid_api_key", /klucz/)
    await gateway.restrict({ family: ["console"] })
    await refused(await gateway.send("family", list), 404, "model_not_found", NO_MODEL)
  })

  test("doesn't exist for other accounts, and a name is never a path", async () => {
    const value = settings()
    value.accounts.free = { type: "direct" }
    const gateway = await exposing({ ...value, connectedProviders: {}, clients: { family: { ...value.clients.family, accounts: ["console", "go", "free"] } } })
    // "opencode" is a provider the admin connected, which the family may use, but only through the settings.
    for (const name of ["console", "chatgpt", "free", "opencode", "nowhere", "GO", "constructor", "__proto__"]) {
      const known = /^[a-z0-9]/i.test(name)
      await refused(await gateway.send("family", `/v1/accounts/${name}/models`), 404, known ? "model_not_found" : "unknown_endpoint", /./)
    }
    for (const path of ["/v1/accounts/models", "/v1/accounts//models", "/v1/accounts/%2e%2e%2fgo/models", "/v1/accounts/go%2fx/models", "/v1/accounts/go/home", "/v1/accounts/go/accounts/go/models", "/v1/accounts/go/models/"])
      await refused(await gateway.send("family", path), 404, "unknown_endpoint", /adresu/)
    for (const path of ["/v1/accounts/go/embeddings", "/v1/accounts/go/models", "/v1/accounts/go/accounts/go/responses"])
      await refused(await gateway.send("family", path, ask), 404, "unknown_endpoint", /adresu/)
    expect(upstream.calls).toHaveLength(0)
  })
})

describe("asking an exposed account", () => {
  const responses = "/v1/accounts/go/responses"

  test("goes through to its own model, streamed and within the conversation", async () => {
    const gateway = await exposing()
    const usage = { input_tokens: 12, output_tokens: 3 }
    upstream.reply = () => sse({ type: "response.created" }, { type: "response.completed", response: { usage } })
    const headers = { "x-opencode-session": "ses_affinity" }
    const response = await gateway.send("family", responses, { ...ask, reasoning: { effort: "max" } }, { headers })
    expect(response.status).toBe(200)
    expect(response.headers.get("content-type")).toContain("text/event-stream")
    expect(await response.text()).toBe(
      `data: {"type":"response.created"}\n\ndata: ${JSON.stringify({ type: "response.completed", response: { usage } })}\n\n`,
    )
    const [call] = upstream.calls
    expect(call.url).toBe(`${GO}/responses`)
    // The effort is fitted to what the model knows.
    expect(call.json).toEqual({ ...ask, reasoning: { effort: "high" } })
    expect(call.headers.get("authorization")).toBe(`Bearer ${SECRETS.opencode}`)
    expect(call.headers.get("x-opencode-session")).toBe("ses_affinity")
    expect(logs.at(-1)).toMatch(
      /^\[gateway\] client=family endpoint=responses model=go\/kimi source=go\/kimi input=12 output=3 status=200 ms=\d+$/,
    )
    expect((await gateway.rpc.call("overview")).health["go/kimi"]).toMatchObject({ ok: true })
  })

  test("works for signed clients, clients the admin let in, and the owner", async () => {
    const gateway = await exposing()
    await gateway.restrict({ admin: ["go"] })
    for (const key of [gateway.signed, SECRETS.admin, gateway.owner])
      expect((await gateway.send(undefined, responses, ask, gateway.as(key))).status).toBe(200)
    expect(upstream.calls.map(call => call.url)).toEqual(Array(3).fill(`${GO}/responses`))
  })

  test("speaks chat completions and draws", async () => {
    const gateway = await exposing()
    upstream.reply = () => Response.json({ choices: [] })
    const chat = { model: "glm", messages: [{ role: "user", content: SECRETS.text }] }
    expect(await (await gateway.send("family", "/v1/accounts/go/chat/completions", chat)).json()).toEqual({ choices: [] })
    const form = new FormData()
    form.set("model", "painter")
    form.set("prompt", "x")
    expect((await gateway.send("family", "/v1/accounts/go/images/generations", { model: "painter", prompt: "x" })).status).toBe(200)
    expect((await gateway.send("family", "/v1/accounts/go/images/edits", form)).status).toBe(200)
    expect(upstream.calls.map(call => call.url)).toEqual([`${GO}/chat/completions`, `${GO}/images/generations`, `${GO}/images/edits`])
    expect((await upstream.calls[2].form()).get("model")).toBe("painter")
  })

  test("marks encrypted thoughts, and gives back only its own", async () => {
    const gateway = await exposing()
    const mark = sealOf({ account: "go", model: "kimi" })
    upstream.reply = () => sse({ type: "reasoning", encrypted_content: "abc" })
    const input = [
      { type: "reasoning", encrypted_content: `${mark}mine` },
      { type: "reasoning", encrypted_content: "gw-00000000:other" },
    ]
    const response = await gateway.send("family", responses, { ...ask, input })
    expect(await response.text()).toContain(`"encrypted_content":"${mark}abc"`)
    expect(upstream.calls[0].json.input).toEqual([{ type: "reasoning", encrypted_content: "mine" }])
  })

  test("is refused for any model but those on the list, or at the wrong address", async () => {
    const gateway = await exposing()
    for (const model of ["nothing", "trains-on-you", "old", "judge", "gpt-fast", "claude", "go/kimi", "szybki", "KIMI", "", null, undefined, ["kimi"], "painter"])
      await refused(await gateway.send("family", responses, { ...ask, model }), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send("family", "/v1/accounts/go/chat/completions", { ...ask, model: "painter" }), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send("family", "/v1/accounts/go/images/generations", { model: "kimi", prompt: "x" }), 404, "model_not_found", NO_MODEL)
    // Without the account in the address, only names from the settings count.
    await refused(await gateway.send("family", "/v1/responses", ask), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send("family", "/v1/responses", { ...ask, model: "go/kimi" }), 404, "model_not_found", NO_MODEL)
    expect(upstream.calls).toHaveLength(0)
  })

  test("is refused for an account that isn't exposed, or that the client may not use", async () => {
    const gateway = await exposing()
    await refused(await gateway.send("admin", responses, ask), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send("admin", "/v1/accounts/chatgpt/responses", { ...ask, model: "gpt-fast" }), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send("family", "/v1/accounts/nowhere/responses", ask), 404, "model_not_found", NO_MODEL)
    await gateway.restrict({ family: ["console"], ola: [] })
    await refused(await gateway.send("family", responses, ask), 404, "model_not_found", NO_MODEL)
    await refused(await gateway.send(undefined, responses, ask, gateway.as(gateway.signed)), 404, "model_not_found", NO_MODEL)

    await gateway.restrict({})
    expect((await gateway.send("family", responses, ask)).status).toBe(200)
    await gateway.writeConfig(settings({ expose: false }))
    await refused(await gateway.send("family", responses, ask), 404, "model_not_found", NO_MODEL)
    expect(upstream.calls).toHaveLength(1)
  })

  test("says plainly when the account can't answer, before and during a stream", async () => {
    const gateway = await exposing()
    const error = { type: "GoUsageLimitError", message: "Weekly usage limit reached" }
    upstream.reply = () => failure(429, { error })
    await refused(await gateway.send("family", responses, ask), 429, "insufficient_quota", /^Wykorzystano limit na modele\./)
    expect(logs.at(-1)).toContain("model=go/kimi source=go/kimi code=GoUsageLimitError failed=go:429")
    expect((await gateway.rpc.call("overview")).health["go/kimi"]).toMatchObject({ ok: false, code: "limit" })

    upstream.reply = () => sse({ type: "error", error })
    const text = await (await gateway.send("family", responses, ask)).text()
    expect(text).toContain("Wykorzystano limit na modele.")
    expect(text).not.toContain("Weekly")

    upstream.reply = () => failure(400, { error: { message: "too long" } })
    const wrong = await gateway.send("family", responses, ask)
    expect(wrong.status).toBe(400)
    expect(await wrong.json()).toEqual({ error: { message: "too long" } })

    gateway.opencode.connected = false
    await refused(await gateway.send("family", responses, ask), 503, "account_not_ready", NOT_CONNECTED)
  })

  test("a ChatGPT account answers, but not in chat completions", async () => {
    const value = settings()
    value.accounts.chatgpt = { type: "connection", integration: "openai", expose: true }
    const gateway = await exposing(value)
    const body = { ...ask, model: "gpt-fast" }
    expect((await gateway.send("admin", "/v1/accounts/chatgpt/responses", body)).status).toBe(200)
    await refused(await gateway.send("admin", "/v1/accounts/chatgpt/chat/completions", body), 404, "model_not_found", NO_MODEL)
    expect(upstream.calls.map(call => call.url)).toEqual([`${CODEX}/responses`])
  })

  test("an account with a key uses the client's own", async () => {
    const value = settings()
    value.accounts.console = { type: "key", baseURL: CONSOLE, expose: true }
    const gateway = await exposing(value)
    expect((await gateway.send("family", "/v1/accounts/console/responses", { ...ask, model: "gpt-fast" })).status).toBe(200)
    expect(upstream.calls[0].headers.get("authorization")).toBe(`Bearer ${SECRETS.familyConsole}`)
  })
})
