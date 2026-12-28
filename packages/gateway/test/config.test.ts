import { describe, expect, test } from "bun:test"
import { chmod, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ConfigFile, parseConfig } from "../src/config"
import { Keys } from "../src/keys"
import { config, CONSOLE, harness, keyHash, logs, refused, SECRETS, started, start, upstream } from "./harness"

harness()

const ask = { model: "szybki", input: "hi" }

describe("a config that isn't right is refused as a whole", () => {
  const shared = { console: { type: "key", baseURL: "https://a.test", shared: true } }
  const broken: Record<string, [(value: ReturnType<typeof config>) => unknown, RegExp]> = {
    "a list": [() => [], /config must be an object/],
    "no accounts": [({ accounts, ...rest }) => rest, /accounts must be an object/],
    "no clients": [({ clients, ...rest }) => rest, /clients must be an object/],
    "no models": [({ models, ...rest }) => rest, /models must be a list/],
    "an unknown account type": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "oauth" } } }),
      /accounts\.x\.type/,
    ],
    "another integration": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "connection", integration: "anthropic" } } }),
      /accounts\.x\.integration/,
    ],
    "an OpenCode sign-in without an address": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "connection", integration: "opencode" } } }),
      /accounts\.x\.baseURL must be an HTTP\(S\) URL/,
    ],
    "an address that isn't HTTP": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "key", baseURL: "file:///etc" } } }),
      /accounts\.x\.baseURL/,
    ],
    "an account name with a path": [
      value => ({ ...value, accounts: { ...value.accounts, "../x": { type: "key", baseURL: "https://a.test" } } }),
      /accounts\.\.\.\/x/,
    ],
    "a client name with a path": [
      value => ({ ...value, clients: { "a/b": { keyHash: keyHash("a"), accounts: ["console"] } } }),
      /clients\.a\/b/,
    ],
    "a plain key instead of its hash": [
      value => ({ ...value, clients: { x: { keyHash: "x".repeat(64), accounts: ["console"] } } }),
      /clients\.x\.keyHash must be/,
    ],
    "one key for two clients": [
      value => ({ ...value, clients: { ...value.clients, x: { keyHash: keyHash(SECRETS.admin), accounts: ["console"] } } }),
      /clients\.x\.keyHash belongs to another client/,
    ],
    "a client without accounts": [
      value => ({ ...value, clients: { x: { keyHash: keyHash("x"), accounts: [] } } }),
      /clients\.x\.accounts/,
    ],
    "a client of an unknown account": [
      value => ({ ...value, clients: { x: { keyHash: keyHash("x"), accounts: ["consol"] } } }),
      /unknown account: consol/,
    ],
    "a model of an unknown account": [
      value => ({ ...value, models: [{ id: "x", sources: ["openai/gpt"] }] }),
      /unknown account: openai/,
    ],
    "a source without a model": [value => ({ ...value, models: [{ id: "x", sources: ["console/"] }] }), /account\/model/],
    "a source without an account": [value => ({ ...value, models: [{ id: "x", sources: ["gpt"] }] }), /account\/model/],
    "a model without a list of sources": [value => ({ ...value, models: [{ id: "x", name: "X" }] }), /models\.x\.sources/],
    "a model twice under one name": [
      value => ({ ...value, models: [{ id: "x", sources: ["console/gpt", "console/gpt"] }] }),
      /models\.x\.sources names a model twice/,
    ],
    "two models with one name": [
      value => ({ ...value, models: [{ id: "x", sources: [] }, { id: "y", name: "X", sources: [] }] }),
      /models\.y\.name belongs to another model/,
    ],
    "models that need no account next to others": [
      value => ({
        ...value,
        accounts: { ...value.accounts, free: { type: "direct" } },
        models: [{ id: "x", sources: ["console/gpt", "free/gpt"] }],
      }),
      /models\.x\.sources mixes/,
    ],
    "a default that isn't a chat model": [value => ({ ...value, default: "obrazki" }), /default must be/],
    "a model named like a source": [
      value => ({ ...value, models: [{ id: "console/gpt", sources: ["console/gpt"] }] }),
      /without "\/"/,
    ],
    "an unknown model type": [
      value => ({ ...value, models: [{ id: "x", type: "video", sources: ["console/gpt"] }] }),
      /models\.x\.type/,
    ],
    "two clients that would read one key file": [
      value => ({
        ...value,
        accounts: {
          a: { type: "key", baseURL: "https://a.test" },
          "a-b": { type: "key", baseURL: "https://b.test" },
        },
        clients: {
          "b-c": { keyHash: keyHash("1"), accounts: ["a"] },
          c: { keyHash: keyHash("2"), accounts: ["a-b"] },
        },
        models: [],
      }),
      /share the key file a-b-c/,
    ],
    "a sharing mark that isn't true or false": [
      value => ({ ...value, accounts: { ...value.accounts, console: { ...shared.console, shared: "yes" } } }),
      /accounts\.console\.shared/,
    ],
    "an exposure that isn't true or false": [
      value => ({ ...value, accounts: { ...value.accounts, console: { ...shared.console, expose: "yes" } } }),
      /accounts\.console\.expose must be true or false/,
    ],
    "an exposure of a sign-in that isn't true or false": [
      value => ({ ...value, accounts: { ...value.accounts, chatgpt: { type: "connection", integration: "openai", expose: null } } }),
      /accounts\.chatgpt\.expose must be true or false/,
    ],
    "an exposure of models that need no account": [
      value => ({ ...value, accounts: { ...value.accounts, free: { type: "direct", expose: true } } }),
      /accounts\.free\.expose can't be true/,
    ],
    "signed clients with an account that has a key for each client": [
      value => ({ ...value, signedClients: { accounts: ["console"] } }),
      /needs "shared": true in console/,
    ],
    "signed clients with an unknown account": [
      value => ({ ...value, signedClients: { accounts: ["consol"] } }),
      /signedClients\.accounts names an unknown account/,
    ],
    "signed clients with a wrong list of exceptions": [
      value => ({ ...value, accounts: { ...value.accounts, ...shared }, signedClients: { accounts: ["console"], except: "x" } }),
      /signedClients\.except/,
    ],
  }
  for (const [name, [change, message]] of Object.entries(broken))
    test(name, () => expect(() => parseConfig(JSON.stringify(change(config())))).toThrow(message))

  test("while the right one parses", () => {
    const parsed = parseConfig(JSON.stringify(config()))
    expect(parsed.clients.map(client => [client.name, ...client.accounts])).toEqual([
      ["family", "console"],
      ["admin", "chatgpt", "console"],
    ])
    expect(parsed.settings.models[0].sources).toEqual([
      { account: "chatgpt", model: "gpt-fast" },
      { account: "console", model: "gpt-fast" },
    ])
    const nested = { ...config(), models: [{ id: "x", sources: ["console/vendor/model"] }] }
    expect(parseConfig(JSON.stringify(nested)).settings.models[0]).toMatchObject({
      name: "x",
      type: "chat",
      sources: [{ account: "console", model: "vendor/model" }],
    })
  })
})

test("a sign-in or a key may be exposed, and isn't unless the config says so", () => {
  const go = { type: "connection", integration: "opencode", baseURL: "https://go.test" }
  const accounts = {
    chatgpt: { type: "connection", integration: "openai", expose: true },
    go: { ...go, expose: true },
    console: { type: "key", baseURL: CONSOLE, expose: true },
    closed: { ...go, expose: false },
    plain: go,
    free: { type: "direct", expose: false },
  }
  const parsed = parseConfig(JSON.stringify({ accounts, clients: {}, models: [] }))
  const exposed = Array.from(parsed.accounts).filter(([, account]) => "expose" in account && account.expose)
  expect(exposed.map(([name]) => name)).toEqual(["chatgpt", "go", "console"])
})

describe("a changed file counts without a restart", () => {
  test("the config: a new model, then a broken file, then a removed one", async () => {
    const gateway = await started()
    const settings = config()
    settings.models = [{ id: "nowy", sources: ["console/new"] }]
    await gateway.writeConfig(settings)
    expect((await gateway.send("family", "/v1/responses", { ...ask, model: "nowy" })).status).toBe(200)
    await refused(await gateway.send("family", "/v1/responses", ask), 404, "model_not_found", /model/)

    await gateway.writeConfig('{"accounts":')
    expect((await gateway.send("family", "/v1/responses", { ...ask, model: "nowy" })).status).toBe(200)
    expect((await gateway.send("family", "/healthz")).status).toBe(200)
    await rm(gateway.configFile)
    expect((await gateway.send("family", "/v1/responses", { ...ask, model: "nowy" })).status).toBe(200)
    // Once for each problem, not for every request.
    expect(logs.filter(line => line.startsWith("[gateway] config ignored, keeping the previous one"))).toHaveLength(2)

    await gateway.writeConfig(config())
    expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
  })

  test("the config as Kubernetes updates it, by moving a symlink", async () => {
    const { directory, configFile } = await start()
    const versions = ["one", "two"].map(name => join(directory, `${name}.json`))
    // Same length and close in time, so only the inode tells them apart.
    for (const [index, path] of versions.entries())
      await writeFile(path, JSON.stringify({ accounts: {}, clients: {}, models: [], version: index }))
    const point = async (path: string) => {
      await symlink(path, `${configFile}.new`)
      await rename(`${configFile}.new`, configFile)
    }
    await point(versions[0])
    const file = new ConfigFile(configFile)
    const first = await file.read()
    expect(first).toBeDefined()
    expect(await file.read()).toBe(first)
    await point(versions[1])
    expect(await file.read()).not.toBe(first)
  })

  test("a client's own key: replaced, then taken away", async () => {
    const gateway = await started()
    const key = () => upstream.calls.at(-1)!.headers.get("authorization")
    await gateway.send("family", "/v1/responses", ask)
    expect(key()).toBe(`Bearer ${SECRETS.familyConsole}`)
    await gateway.writeKey("console", "family", "replaced")
    await gateway.send("family", "/v1/responses", ask)
    expect(key()).toBe("Bearer replaced")
    await rm(join(gateway.keysDirectory, "console-family"))
    await refused(await gateway.send("family", "/v1/responses", ask), 503, "account_not_ready", /klucza/)
    expect(upstream.calls).toHaveLength(2)
  })
})

test("without a valid config nobody gets in, and the gateway recovers by itself", async () => {
  const gateway = await start()
  await gateway.writeConfig("{}")
  await gateway.setup()
  const { retry } = await refused(await gateway.send("family", "/v1/responses", ask), 503, "not_configured", /gotowa/)
  expect(retry).toBe(true)
  expect((await gateway.send(undefined, "/healthz")).status).toBe(503)
  await gateway.writeConfig(config())
  expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
})

test("a key file that isn't one plain key counts as missing, and its text stays out of the log", async () => {
  const { keysDirectory, stateDirectory, writeKey } = await start()
  const keys = new Keys(keysDirectory, stateDirectory)
  const account = { type: "key", baseURL: CONSOLE, shared: false, key: "console", name: "", provider: "" } as const
  for (const text of ["", "\n", `${SECRETS.familyConsole}\nsecond line`, "key with spaces", "zażółć", "a\0b"]) {
    await writeKey("console", "family", text)
    expect(await keys.read("console", account, "family")).toBeUndefined()
  }
  await chmod(join(keysDirectory, "console-family"), 0o000)
  expect(await keys.read("console", account, "family")).toBeUndefined()
  expect(logs.at(-1)).toBe("[gateway] can't read the key file console-family: EACCES")
  expect(logs.join("\n")).not.toContain("spaces")
  expect(await keys.read("console", account, "nobody")).toBeUndefined()
})
