import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CODEX, config, CONSOLE, failure, harness, refused, SECRETS, sse, started, upstream } from "./harness"

harness()

const home = () => ({
  ...config(),
  accounts: {
    chatgpt: { type: "connection", integration: "openai", name: "ChatGPT" },
    console: { type: "key", baseURL: CONSOLE, shared: true, key: "opencode", name: "OpenCode", provider: "opencode" },
    go: { type: "key", baseURL: `${CONSOLE}/go`, shared: true, key: "opencode", name: "OpenCode Go", provider: "opencode-go" },
    free: { type: "direct", name: "Darmowe" },
  } as Record<string, object>,
  clients: {},
  signedClients: { accounts: ["console", "go", "free"] },
  default: "szybki",
  models: [
    { id: "szybki", name: "Szybki", sources: ["chatgpt/gpt-fast", "go/kimi"], effort: "low", pastLimit: true },
    { id: "prywatny", name: "Prywatny", sources: ["chatgpt/gpt-fast"] },
    { id: "darmowy", name: "Darmowy", sources: ["free/whale-free", "free/gone-free"] },
    { id: "obrazki", name: "Obrazki", type: "image", sources: ["console/gpt-image-2"] },
  ],
})

const info = (providerID: string, id: string, more: object = {}) => ({
  providerID,
  id,
  name: id.toUpperCase(),
  type: "chat",
  status: "active",
  limit: { context: 400_000, output: 32_000 },
  capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
  variants: [{ id: "low" }, { id: "high" }],
  cost: [{ input: 1, output: 2 }],
  ...more,
})

async function admin() {
  const gateway = await started(home() as never)
  gateway.catalog.available = [
    info("openai", "gpt-fast", { cost: [] }),
    info("opencode-go", "kimi", { limit: { context: 200_000, output: 64_000 }, capabilities: { tools: true, input: ["text"] } }),
    info("opencode", "claude"),
    info("opencode", "whale-free", { cost: [{ input: 0, output: 0 }] }),
    info("opencode", "old", { status: "deprecated" }),
    info("opencode", "judge", { type: "decision" }),
  ]
  const signed = `ola.${createHmac("sha256", SECRETS.signing).update("ola").digest("hex")}`
  await writeFile(join(gateway.keysDirectory, "clients.secret"), SECRETS.signing)
  const as = (key: string) => ({ headers: { authorization: `Bearer ${key}` } })
  const owner = async () => readFile(join(gateway.stateDirectory, "keys", "owner.key"), "utf8")
  const homeFor = async (key: string) => (await gateway.send(undefined, "/v1/home", undefined, as(key))).json() as Promise<any>
  return { ...gateway, signed, as, owner, homeFor }
}

const accepting = () => void (upstream.reply = () => failure(404, { error: { code: "model_not_found" } }))

describe("the overview", () => {
  test("has the settings, who may use what, and the models to choose from", async () => {
    const gateway = await admin()
    const { settings, accounts, offers, health } = await gateway.rpc.call("overview")
    expect(settings.default).toBe("szybki")
    expect(settings.models[0]).toEqual({
      id: "szybki", name: "Szybki", type: "chat", sources: ["chatgpt/gpt-fast", "go/kimi"], effort: "low", pastLimit: true,
    })
    expect(accounts).toEqual([
      { id: "chatgpt", name: "ChatGPT", provider: "openai", kind: "connection", family: false, ready: true },
      { id: "console", name: "OpenCode", provider: "opencode", kind: "key", family: true, ready: false, key: "opencode" },
      { id: "go", name: "OpenCode Go", provider: "opencode-go", kind: "key", family: true, ready: false, key: "opencode" },
      { id: "free", name: "Darmowe", provider: "opencode", kind: "direct", family: true, ready: true },
    ])
    expect(offers.map((offer: any) => offer.source)).toEqual([
      "chatgpt/gpt-fast", "console/claude", "go/kimi", "free/whale-free",
      // In the settings, though the catalog doesn't know it.
      "free/gone-free", "console/gpt-image-2",
    ])
    expect(offers[2]).toEqual({
      source: "go/kimi", account: "go", model: "kimi", name: "KIMI", type: "chat", images: false, context: 200_000, efforts: ["low", "high"],
    })
    expect(health).toEqual({})
  })
})

describe("saving", () => {
  test("counts at once and survives a restart", async () => {
    const gateway = await admin()
    const { version, settings } = await gateway.rpc.call("overview")
    settings.models[0].name = "Błyskawiczny"
    settings.models.push({ id: "", name: "Do nauki żółwi", type: "chat", sources: [], pastLimit: true })
    const saved = await gateway.rpc.call("save", { version, settings })
    expect(saved.settings.models.map((model: any) => model.id)).toEqual(["szybki", "prywatny", "darmowy", "obrazki", "do-nauki-zolwi"])
    const again = await gateway.rpc.call("overview")
    expect(again).toMatchObject(saved)
    await gateway.setup()
    expect((await gateway.rpc.call("overview")).version).toBe(saved.version)
    expect((await gateway.homeFor(await gateway.owner())).models[0].name).toBe("Błyskawiczny")
  })

  test("over somebody else's change is refused, and so is what makes no sense", async () => {
    const gateway = await admin()
    const { version, settings } = await gateway.rpc.call("overview")
    const change = (edit: (value: any) => void) => {
      const copy = structuredClone(settings)
      edit(copy)
      return gateway.rpc.call("save", { version, settings: copy })
    }
    const wrong: [(value: any) => void, RegExp][] = [
      [value => (value.default = "obrazki"), /default/],
      [value => value.models.pop(), /Image models/],
      [value => value.models.push({ id: "", name: "Rysunki", type: "image", sources: [] }), /Image models/],
      [value => value.models[0].sources.push("free/whale-free"), /mixes/],
      [value => value.models[0].sources.push("nowhere/x"), /unknown account/],
      [value => (value.models[0].name = " "), /1 to 40/],
      [value => (value.models[0].name = "darmowy"), /belongs to another/],
      [value => (value.models[0].effort = "hard"), /effort/],
    ]
    for (const [edit, message] of wrong) {
      const answer = await change(edit)
      expect(answer.type).toBe("invalid")
      expect(answer.data.message).toMatch(message)
    }
    // Two at the same moment: one of them has to look again.
    const answers = await Promise.all([change(value => value.models.reverse()), change(value => (value.default = "darmowy"))])
    expect(answers.map(answer => answer.type)).toEqual([undefined, "changed"])
  })

  test("a file that broke lets the owner in to repair it, and one that names an account that is gone still counts", async () => {
    const gateway = await admin()
    const file = join(gateway.stateDirectory, "settings.json")
    await writeFile(file, "{")
    const { version, settings } = await gateway.rpc.call("overview")
    expect(settings.default).toBe("szybki")
    expect((await gateway.homeFor(await gateway.owner())).default).toBe("szybki")
    expect((await gateway.send(undefined, "/v1/home", undefined, gateway.as(gateway.signed))).status).toBe(503)
    expect((await gateway.rpc.call("save", { version, settings })).version).toBe(version)
    expect((await gateway.homeFor(gateway.signed)).default).toBe("darmowy")
    await writeFile(file, JSON.stringify({ default: "x", models: [{ id: "x", name: "X", sources: ["gone/a", "go/kimi"] }] }))
    expect((await gateway.rpc.call("overview")).settings.models[0].sources).toEqual(["go/kimi"])
  })
})

describe("the shared key", () => {
  test("is asked about first, is saved for the gateway only, and opens every account that needs it", async () => {
    const gateway = await admin()
    upstream.reply = () => failure(401, { error: { type: "authentication_error" } })
    expect(await gateway.rpc.call("setKey", { key: "opencode", value: SECRETS.sharedConsole })).toEqual({ accepted: false })
    expect(await gateway.rpc.call("setKey", { key: "opencode", value: "two words" })).toEqual({ accepted: false })
    expect((await gateway.homeFor(gateway.signed)).models.map((model: any) => model.id)).toEqual(["darmowy"])

    accepting()
    expect(await gateway.rpc.call("setKey", { key: "opencode", value: ` ${SECRETS.sharedConsole}\n` })).toEqual({ accepted: true })
    const file = join(gateway.stateDirectory, "keys", "opencode.shared")
    expect(await readFile(file, "utf8")).toBe(SECRETS.sharedConsole)
    expect((await stat(file)).mode & 0o777).toBe(0o600)
    const overview = await gateway.rpc.call("overview")
    expect(overview.accounts.map((account: any) => account.ready)).toEqual([true, true, true, true])
    expect(JSON.stringify(overview)).not.toContain(SECRETS.sharedConsole)

    await gateway.rpc.call("removeKey", { key: "opencode" })
    expect((await gateway.rpc.call("overview")).accounts[1].ready).toBe(false)
    await expect(gateway.rpc.call("setKey", { key: "../x", value: "x" })).rejects.toThrow("No account")
  })

  test("isn't lost or taken for a wrong one when the provider is away", async () => {
    const gateway = await admin()
    upstream.down.add("console.test")
    await expect(gateway.rpc.call("setKey", { key: "opencode", value: "abc" })).rejects.toThrow("doesn't answer")
  })
})

describe("what an instance gets", () => {
  test("the models it can use now, in order, with a default that works", async () => {
    const gateway = await admin()
    const poor = await gateway.homeFor(gateway.signed)
    expect(poor.default).toBe("darmowy")
    expect(poor.models).toEqual([
      expect.objectContaining({
        id: "darmowy",
        direct: true,
        sources: [
          { providerID: "opencode", id: "whale-free" },
          { providerID: "opencode", id: "gone-free" },
        ],
      }),
    ])

    accepting()
    await gateway.rpc.call("setKey", { key: "opencode", value: SECRETS.sharedConsole })
    const rich = await gateway.homeFor(gateway.signed)
    expect(rich.default).toBe("szybki")
    expect(rich.models.map((model: any) => model.id)).toEqual(["szybki", "darmowy", "obrazki"])
    // Nothing about the subscription they can't use.
    expect(rich.models[0]).toMatchObject({
      direct: false,
      sources: [{ providerID: "opencode-go", id: "kimi" }],
      can: { context: 200_000, output: 64_000, reads: ["text"], tools: true, efforts: ["low", "high"] },
    })

    const own = await gateway.homeFor(await gateway.owner())
    expect(own.models.map((model: any) => model.id)).toEqual(["szybki", "prywatny", "darmowy", "obrazki"])
    expect(own.models[0].can).toMatchObject({ context: 200_000, output: 32_000, reads: ["text", "image"] })
  })

  test("a free model keeps its provider's name, although this OpenCode renamed it", async () => {
    const gateway = await admin()
    const name = async () =>
      (await gateway.rpc.call("overview")).offers.find((offer: { source: string }) => offer.source === "free/whale-free").name
    const own = Symbol.for("home-models")
    expect(await name()).toBe("WHALE-FREE")
    Object.assign(globalThis, { [own]: { names: new Map([["whale-free", "Whale Free"]]) } })
    expect(await name()).toBe("Whale Free")
    Reflect.deleteProperty(globalThis, own)
  })

  test("a free model is never asked through the gateway", async () => {
    const gateway = await admin()
    for (const key of [gateway.signed, await gateway.owner()]) {
      const response = await gateway.send(undefined, "/v1/responses", { model: "darmowy", input: "x" }, gateway.as(key))
      expect(response.status).toBe(404)
    }
    expect(upstream.calls).toHaveLength(0)
  })
})

describe("a check", () => {
  test("asks the source for one word and remembers how it went", async () => {
    const gateway = await admin()
    upstream.reply = () => sse({ type: "response.created" }, { type: "response.completed", response: { usage: {} } })
    expect(await gateway.rpc.call("check", { source: "chatgpt/gpt-fast" })).toMatchObject({ ok: true, ms: expect.any(Number) })
    expect(upstream.calls[0].url).toBe(`${CODEX}/responses`)
    expect(upstream.calls[0].json).toMatchObject({ model: "gpt-fast", stream: true, store: false, reasoning: { effort: "low" } })

    const resets_at = Math.floor(Date.now() / 1000) + 3600
    upstream.reply = () => failure(429, { error: { type: "usage_limit_reached", resets_at } })
    const limited = await gateway.rpc.call("check", { source: "chatgpt/gpt-fast" })
    expect(limited).toMatchObject({ ok: false, code: "limit", resetsAt: resets_at * 1000 })
    expect(await gateway.rpc.call("check", { source: "go/kimi" })).toMatchObject({ ok: false, code: "account" })

    expect(await gateway.rpc.call("check", { source: "free/whale-free" })).toMatchObject({ ok: true })
    gateway.rpc.free = async () => {
      throw new Error("Free usage limit reached")
    }
    expect(await gateway.rpc.call("check", { source: "free/whale-free" })).toMatchObject({ ok: false, code: "limit" })
    const { health } = await gateway.rpc.call("overview")
    expect(Object.keys(health)).toEqual(["chatgpt/gpt-fast", "go/kimi", "free/whale-free"])
    expect(health["chatgpt/gpt-fast"]).toEqual(limited)

    for (const source of ["console/gpt-image-2", "console/anything", "nowhere"])
      await expect(gateway.rpc.call("check", { source })).rejects.toThrow("Only a chat model")
  })
})

describe("per-client account overrides", () => {
  test("limits or widens which accounts a named client may use without affecting owner", async () => {
    const gateway = await admin()
    accepting()
    await gateway.rpc.call("setKey", { key: "opencode", value: SECRETS.sharedConsole })
    const before = await gateway.rpc.call("overview")

    // Default signed client ("ola") sees szybki (via go), darmowy, obrazki — NOT prywatny (chatgpt only).
    expect((await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)).toEqual(["szybki", "darmowy", "obrazki"])

    // Restrict "ola" to only "free" — szybki and obrazki disappear for ola, owner still sees everything.
    const saved1 = await gateway.rpc.call("save", {
      version: before.version,
      settings: { ...before.settings, clientAccounts: { ola: ["free"] } },
    })
    expect(saved1.settings.clientAccounts).toEqual({ ola: ["free"] })
    expect((await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)).toEqual(["darmowy"])
    expect((await gateway.homeFor(await gateway.owner())).models.map((m: any) => m.id)).toEqual([
      "szybki",
      "prywatny",
      "darmowy",
      "obrazki",
    ])

    // Forwarding a restricted model for ola returns 404.
    const denied = await gateway.send(undefined, "/v1/responses", { model: "szybki", input: "x" }, gateway.as(gateway.signed))
    expect(denied.status).toBe(404)

    // Grant "ola" chatgpt -> prywatny becomes available for ola too.
    const saved2 = await gateway.rpc.call("save", {
      version: saved1.version,
      settings: { ...saved1.settings, clientAccounts: { ola: ["chatgpt", "go"] } },
    })
    expect((await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)).toEqual(["szybki", "prywatny"])

    // Malformed clientAccounts values and owner overrides are rejected instead of silently ignored.
    for (const bad of [null, [], "ola", { owner: ["free"] }]) {
      const err = await gateway.rpc
        .call("save", { version: saved2.version, settings: { ...saved2.settings, clientAccounts: bad } })
        .catch(e => e)
      expect(err).toMatchObject({ type: "invalid" })
    }

    // Signed client named "owner" is refused.
    const ownerSigned = `owner.${createHmac("sha256", SECRETS.signing).update("owner").digest("hex")}`
    expect((await gateway.send(undefined, "/v1/home", undefined, gateway.as(ownerSigned))).status).toBe(401)

    // Corrupted settings.json retains the last-known-good clientAccounts restrictions.
    const saved3 = await gateway.rpc.call("save", {
      version: saved2.version,
      settings: { ...saved2.settings, clientAccounts: { ola: ["free"] } },
    })
    expect(saved3.settings.clientAccounts).toEqual({ ola: ["free"] })
    await writeFile(join(gateway.stateDirectory, "settings.json"), "{broken")
    expect((await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)).toEqual(["darmowy"])
  })

  test("settings nobody can read since the start close the gateway to everybody but the owner", async () => {
    const gateway = await admin()
    const file = join(gateway.stateDirectory, "settings.json")
    const restricted = { models: home().models, clientAccounts: { ola: ["free"] } }
    const breaks: [string, () => Promise<unknown>][] = [
      ["not JSON", () => writeFile(file, JSON.stringify(restricted).slice(0, -5))],
      ["not settings", () => writeFile(file, "[]")],
      ["wrong restrictions", () => writeFile(file, JSON.stringify({ ...restricted, clientAccounts: { ola: "free" } }))],
      ["not a file", () => rm(file).then(() => mkdir(file))],
    ]
    const owner = gateway.as(await gateway.owner())
    for (const [, breakIt] of breaks) {
      await breakIt()
      // Signed clients and the ones listed in the config alike.
      await gateway.writeConfig({ ...home(), clients: config().clients })
      for (const init of [gateway.as(gateway.signed), gateway.as(SECRETS.family)]) {
        for (const path of ["/v1/home", "/v1/models"])
          await refused(await gateway.send(undefined, path, undefined, init), 503, "not_configured", /Spróbuj/)
        for (const path of ["/v1/responses", "/v1/chat/completions"])
          await refused(await gateway.send(undefined, path, { model: "szybki", input: "x" }, init), 503, "not_configured", /Spróbuj/)
        const drawing = await gateway.send(undefined, "/v1/images/generations", { model: "obrazki", prompt: "x" }, init)
        await refused(drawing, 503, "not_configured", /Spróbuj/)
      }
      expect((await gateway.send(undefined, "/v1/models", undefined, owner)).status).toBe(200)
      expect((await gateway.rpc.call("overview")).settings.default).toBe("szybki")
    }
    expect(upstream.calls).toHaveLength(0)

    await rm(file, { recursive: true })
    await writeFile(file, JSON.stringify(restricted))
    expect((await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)).toEqual(["darmowy"])
  })

  test("restrictions stay when the file with them disappears", async () => {
    const gateway = await admin()
    accepting()
    await gateway.rpc.call("setKey", { key: "opencode", value: SECRETS.sharedConsole })
    const file = join(gateway.stateDirectory, "settings.json")
    const ids = async () => (await gateway.homeFor(gateway.signed)).models.map((m: any) => m.id)
    // Without a file from the start, the config counts.
    expect(await ids()).toEqual(["szybki", "darmowy", "obrazki"])

    // Only read, never saved here, as after a restart.
    await writeFile(file, JSON.stringify({ models: home().models, clientAccounts: { ola: ["free"] } }))
    expect(await ids()).toEqual(["darmowy"])
    await rm(file)
    expect(await ids()).toEqual(["darmowy"])
    const denied = await gateway.send(undefined, "/v1/responses", { model: "szybki", input: "x" }, gateway.as(gateway.signed))
    expect(denied.status).toBe(404)

    // The admin still sees them, and saving writes them back.
    const { version, settings } = await gateway.rpc.call("overview")
    expect(settings.clientAccounts).toEqual({ ola: ["free"] })
    await gateway.rpc.call("save", { version, settings })
    expect(JSON.parse(await readFile(file, "utf8")).clientAccounts).toEqual({ ola: ["free"] })

    // An account that left the config in the meantime doesn't break the kept settings.
    await rm(file)
    const { go, ...accounts } = home().accounts
    await gateway.writeConfig({
      ...home(), accounts, signedClients: { accounts: ["console", "free"] }, default: "prywatny", models: home().models.slice(1),
    })
    expect(await ids()).toEqual(["darmowy"])
    expect((await gateway.rpc.call("overview")).settings.models[0].sources).toEqual(["chatgpt/gpt-fast"])
  })
})
