import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { CODEX, config, CONSOLE, failure, harness, keyHash, logs, refused, SECRETS, started, upstream } from "./harness"

harness()

const NO_MODEL = "Ten model nie jest dostępny. Wybierz inny z listy."
const ask = { model: "szybki", input: SECRETS.text }

describe("client keys", () => {
  test("only a known bearer key gets in", async () => {
    const gateway = await started()
    const attempts = [
      {},
      { authorization: "" },
      { authorization: SECRETS.family },
      { authorization: "Bearer " },
      { authorization: "Bearer wrong" },
      { authorization: `Basic ${btoa(`opencode:${SECRETS.family}`)}` },
      { authorization: `Bearer ${keyHash(SECRETS.family)}` },
      { "x-api-key": SECRETS.family },
    ]
    for (const headers of attempts)
      for (const path of ["/v1/models", "/v1/responses", "/anything"]) {
        const body = path === "/v1/responses" ? ask : undefined
        const response = await gateway.send(undefined, path, body, { headers: headers as Record<string, string> })
        const { retry } = await refused(response, 401, "invalid_api_key", /^Ten klucz dostępu nie działa\./)
        expect(retry).toBe(false)
      }
    expect(upstream.calls).toHaveLength(0)

    expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
    expect((await gateway.send(undefined, "/healthz")).status).toBe(200)
  })

  test("removing a client's line revokes its key without a restart", async () => {
    const gateway = await started()
    expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)

    const { clients, ...rest } = config()
    await gateway.writeConfig({ ...rest, clients: { admin: clients.admin } })
    await refused(await gateway.send("family", "/v1/responses", ask), 401, "invalid_api_key", /klucz/)
    expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(200)
    expect(upstream.calls).toHaveLength(2)
  })
})

describe("clients nobody listed", () => {
  const sign = (name: string, secret: string = SECRETS.signing) =>
    `${name}.${createHmac("sha256", secret).update(name).digest("hex")}`
  const signed = (more: object = {}) => {
    const settings = config()
    settings.accounts.console = { type: "key", baseURL: CONSOLE, shared: true }
    return { ...settings, signedClients: { accounts: ["console"], except: ["gone"], ...more } }
  }
  const asked = async (gateway: Awaited<ReturnType<typeof started>>, key: string) =>
    gateway.send(undefined, "/v1/responses", ask, { headers: { authorization: `Bearer ${key}` } })

  async function withSecret(settings: object = signed()) {
    const gateway = await started()
    await gateway.writeConfig(settings)
    await writeFile(join(gateway.keysDirectory, "clients.secret"), `${SECRETS.signing}\n`)
    await writeFile(join(gateway.keysDirectory, "console.shared"), SECRETS.sharedConsole)
    return gateway
  }

  test("a signed key gets in, with the key everyone shares and only to the accounts for such clients", async () => {
    const gateway = await withSecret()
    const response = await asked(gateway, sign("ola"))
    expect(response.status).toBe(200)
    await response.text()
    expect(upstream.calls[0].url).toBe(`${CONSOLE}/responses`)
    expect(upstream.calls[0].headers.get("authorization")).toBe(`Bearer ${SECRETS.sharedConsole}`)
    expect(logs.some(line => line.includes("client=ola"))).toBe(true)

    const authorization = `Bearer ${sign("ola")}`
    const listed = await gateway.send(undefined, "/v1/models", undefined, { headers: { authorization } })
    const { data } = (await listed.json()) as { data: { id: string }[] }
    expect(data.map(model => model.id)).toEqual(["szybki", "obrazki"])
  })

  test("nothing else gets in: another secret, another name, a listed or a removed one", async () => {
    const gateway = await withSecret()
    const [, signature] = sign("ola").split(".")
    const keys = [
      sign("ola", "guess"),
      `anna.${signature}`,
      `ola.${signature.toUpperCase()}`,
      `ola.${signature}0`,
      `.${signature}`,
      signature,
      sign("a/b"),
      sign("admin"),
      sign("gone"),
    ]
    for (const key of keys) await refused(await asked(gateway, key), 401, "invalid_api_key", /klucz/)
    expect(upstream.calls).toHaveLength(0)
  })

  test("no secret or no such section means nobody", async () => {
    const gateway = await withSecret()
    await rm(join(gateway.keysDirectory, "clients.secret"))
    await refused(await asked(gateway, sign("ola")), 401, "invalid_api_key", /klucz/)
    await refused(await asked(gateway, sign("ola", "")), 401, "invalid_api_key", /klucz/)
    await writeFile(join(gateway.keysDirectory, "clients.secret"), "")
    await refused(await asked(gateway, sign("ola", "")), 401, "invalid_api_key", /klucz/)

    await writeFile(join(gateway.keysDirectory, "clients.secret"), SECRETS.signing)
    await gateway.writeConfig(config())
    await refused(await asked(gateway, sign("ola")), 401, "invalid_api_key", /klucz/)
    expect(upstream.calls).toHaveLength(0)
  })
})

describe("the admin's subscription stays out of reach of a client without it", () => {
  test("a client's request goes to its own account, though the subscription comes first", async () => {
    const gateway = await started()
    await (await gateway.send("family", "/v1/responses", ask)).text()
    expect(upstream.calls.map(call => call.url)).toEqual([`${CONSOLE}/responses`])
    expect(upstream.calls[0].headers.get("authorization")).toBe(`Bearer ${SECRETS.familyConsole}`)

    await (await gateway.send("admin", "/v1/responses", ask)).text()
    expect(upstream.calls[1].url).toBe(`${CODEX}/responses`)
  })

  test("no failure of the client's own account opens it", async () => {
    const gateway = await started()
    const failures = [
      () => failure(500, { error: { message: "broken" } }),
      () => failure(503, {}),
      () => failure(429, { type: "error", error: { type: "BudgetLimitError" } }),
      () => failure(402, { error: { type: "CreditLimitExceeded" } }),
      () => failure(401, {}),
      () => failure(403, {}),
      () => failure(404, {}),
    ]
    for (const reply of failures) {
      upstream.reply = reply
      expect((await gateway.send("family", "/v1/responses", ask)).ok).toBe(false)
    }
    upstream.down.add("console.test")
    await refused(await gateway.send("family", "/v1/responses", ask), 502, "upstream_unreachable", /nie odpowiadają/)
    expect(upstream.hosts()).toEqual(failures.map(() => "console.test"))
  })

  test("a missing key of its own falls back to nothing: no other account, no other client's key", async () => {
    const gateway = await started()
    await rm(join(gateway.keysDirectory, "console-family"))
    for (const name of ["console", "console-", "family", "console-family.bak"])
      await Bun.write(join(gateway.keysDirectory, name), SECRETS.adminConsole)

    const { retry } = await refused(
      await gateway.send("family", "/v1/responses", ask),
      503,
      "account_not_ready",
      "Nie masz jeszcze klucza do tego modelu. Daj znać administratorowi.",
    )
    expect(retry).toBe(false)

    expect(upstream.calls).toHaveLength(0)

    // Someone who may use both accounts gets the other one, still without anybody else's key.
    await gateway.writeConfig({ ...config(), models: [{ id: "szybki", sources: ["console/a", "chatgpt/b"] }] })
    await rm(join(gateway.keysDirectory, "console-admin"))
    expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(200)
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
  })

  test("a model that only the subscription serves is neither listed nor answered", async () => {
    const gateway = await started()
    const response = await gateway.send("family", "/v1/responses", { ...ask, model: "prywatny" })
    await refused(response, 404, "model_not_found", NO_MODEL)
    expect(upstream.calls).toHaveLength(0)

    const names = async (client: "family" | "admin") => {
      const { data } = (await (await gateway.send(client, "/v1/models")).json()) as { data: { id: string }[] }
      return data.map(model => model.id)
    }
    expect(await names("family")).toEqual(["szybki", "obrazki"])
    expect(await names("admin")).toEqual(["szybki", "prywatny", "obrazki"])
  })

  test("only the configured names work, never a provider's model or an account", async () => {
    const gateway = await started()
    const names = [
      "gpt-fast",
      "gpt-private",
      "chatgpt/gpt-fast",
      "chatgpt/gpt-private",
      "console/gpt-fast",
      "chatgpt",
      "openai/gpt-fast",
      "Szybki",
      " szybki",
      "szybki\n",
      "",
      "constructor",
      "__proto__",
      null,
      7,
      ["szybki"],
      { id: "szybki" },
      undefined,
    ]
    for (const client of ["family", "admin"] as const)
      for (const model of names) {
        const response = await gateway.send(client, "/v1/responses", { ...ask, model })
        const { retry } = await refused(response, 404, "model_not_found", NO_MODEL)
        expect(retry).toBe(false)
      }
    expect(upstream.calls).toHaveLength(0)
  })

  test("nothing a client sends besides the model's name picks the account or its key", async () => {
    const gateway = await started()
    const headers = {
      "chatgpt-account-id": "admin",
      "x-opencode-session": "ses_1",
      "x-opencode-account": "chatgpt",
      originator: "opencode",
      cookie: "session=1",
    }
    const body = { ...ask, account: "chatgpt", provider: "chatgpt", sources: ["chatgpt/gpt-fast"] }
    await (await gateway.send("family", "/v1/responses?account=chatgpt", body, { headers })).text()
    const [call] = upstream.calls
    expect(call.url).toBe(`${CONSOLE}/responses`)
    expect(call.headers.get("authorization")).toBe(`Bearer ${SECRETS.familyConsole}`)
    for (const name of ["chatgpt-account-id", "x-opencode-account", "originator", "cookie"])
      expect(call.headers.get(name)).toBeNull()
  })
})

test("an unknown address is refused, and so is a wrong method", async () => {
  const gateway = await started()
  await refused(await gateway.send("family", "/v1/embeddings", ask), 404, "unknown_endpoint", /adresu/)
  await refused(await gateway.send("family", "/v1/responses"), 404, "unknown_endpoint", /adresu/)
  await refused(await gateway.send("family", "/v1/models", ask), 404, "unknown_endpoint", /adresu/)
  expect(logs.filter(line => line.includes("refused=unknown_endpoint status=404"))).toHaveLength(3)
})
