import { describe, expect, test } from "bun:test"
import { chmod, rename, rm, symlink, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { ConfigFile, parseConfig, readKey } from "../src/config"
import { config, harness, keyHash, logs, refused, SECRETS, started, start, upstream } from "./harness"

harness()

const ask = { model: "szybki", input: "hi" }

describe("a config that isn't right is refused as a whole", () => {
  const shared = { console: { type: "key", baseURL: "https://a.test", shared: true } }
  const broken: Record<string, [(value: ReturnType<typeof config>) => unknown, RegExp]> = {
    "a list": [() => [], /config must be an object/],
    "no accounts": [({ accounts, ...rest }) => rest, /accounts must be an object/],
    "no clients": [({ clients, ...rest }) => rest, /clients must be an object/],
    "no models": [({ models, ...rest }) => rest, /models must be an object/],
    "an unknown account type": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "oauth" } } }),
      /accounts\.x\.type/,
    ],
    "another integration": [
      value => ({ ...value, accounts: { ...value.accounts, x: { type: "connection", integration: "anthropic" } } }),
      /accounts\.x\.integration/,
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
      value => ({ ...value, models: { x: { targets: ["openai/gpt"] } } }),
      /unknown account: openai/,
    ],
    "a target without a model": [value => ({ ...value, models: { x: { targets: ["console/"] } } }), /account\/model/],
    "a target without an account": [value => ({ ...value, models: { x: { targets: ["gpt"] } } }), /account\/model/],
    "a model without targets": [value => ({ ...value, models: { x: { name: "X" } } }), /models\.x\.targets/],
    "a model named like a target": [
      value => ({ ...value, models: { "console/gpt": { targets: ["console/gpt"] } } }),
      /without "\/"/,
    ],
    "an unknown model type": [
      value => ({ ...value, models: { x: { type: "video", targets: ["console/gpt"] } } }),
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
        models: {},
      }),
      /share the key file a-b-c/,
    ],
    "a sharing mark that isn't true or false": [
      value => ({ ...value, accounts: { ...value.accounts, console: { ...shared.console, shared: "yes" } } }),
      /accounts\.console\.shared/,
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
    expect(parsed.models.get("szybki")?.targets).toEqual([
      { account: "chatgpt", model: "gpt-fast" },
      { account: "console", model: "gpt-fast" },
    ])
    const nested = { ...config(), models: { x: { targets: ["console/vendor/model"] } } }
    expect(parseConfig(JSON.stringify(nested)).models.get("x")).toMatchObject({
      name: "x",
      type: "chat",
      targets: [{ account: "console", model: "vendor/model" }],
    })
  })
})

describe("a changed file counts without a restart", () => {
  test("the config: a new model, then a broken file, then a removed one", async () => {
    const gateway = await started()
    const settings = config()
    settings.models = { nowy: { targets: ["console/new"] } }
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
      await writeFile(path, JSON.stringify({ accounts: {}, clients: {}, models: {}, version: index }))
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
  const { keysDirectory, writeKey } = await start()
  for (const text of ["", "\n", `${SECRETS.familyConsole}\nsecond line`, "key with spaces", "zażółć", "a\0b"]) {
    await writeKey("console", "family", text)
    expect(await readKey(keysDirectory, "console", "family", false)).toBeUndefined()
  }
  await chmod(join(keysDirectory, "console-family"), 0o000)
  expect(await readKey(keysDirectory, "console", "family", false)).toBeUndefined()
  expect(logs.at(-1)).toBe("[gateway] can't read the key file console-family: EACCES")
  expect(logs.join("\n")).not.toContain("spaces")
  expect(await readKey(keysDirectory, "console", "nobody", false)).toBeUndefined()
})
