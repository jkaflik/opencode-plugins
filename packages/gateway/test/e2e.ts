/**
 * The gateway between two real OpenCode servers, offline: `bun test/e2e.ts` with `opencode` installed.
 *
 * One server runs the plugin and holds a made-up ChatGPT sign-in. The other is a family member's: it finds the models
 * through discovery and talks to them. A small server here plays Console, ChatGPT and Anthropic. Both OpenCode servers
 * get their own home directory, so nobody's real sessions or sign-ins are touched.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { zstdDecompressSync } from "node:zlib"

const root = await mkdtemp(join(tmpdir(), "gateway-e2e-"))
const keep = process.argv.includes("--keep")
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="
const NOTE = "Hasło dnia: borsuk"
const KEYS = { test: "gateway-key-test", admin: "gateway-key-admin" }
const CONSOLE_KEY = "console-key-test"
const ACCESS = "fake-chatgpt-access"
const CLAUDE_KEY = "claude-key-test"

type Json = Record<string, any>
const calls: { path: string; headers: Headers; json: Json }[] = []

const sse = (events: Json[]) =>
  new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })

function answer(item: Json, deltas: Json[]) {
  const usage = {
    input_tokens: 100,
    input_tokens_details: { cached_tokens: 60 },
    output_tokens: 7,
    output_tokens_details: { reasoning_tokens: 0 },
    total_tokens: 107,
  }
  const response = { id: "resp_1", object: "response", output: [item], usage }
  return sse([
    { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [], arguments: "" } },
    ...deltas.map(delta => ({ output_index: 0, item_id: item.id, ...delta })),
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { ...response, status: "completed" } },
  ])
}

function say(text: string) {
  const content = [{ type: "output_text", text, annotations: [] }]
  const parts = text.match(/\S+\s*/g)!.map(delta => ({ type: "response.output_text.delta", content_index: 0, delta }))
  return answer({ type: "message", id: "msg_1", role: "assistant", status: "completed", content }, [
    { type: "response.content_part.added", content_index: 0, part: { type: "output_text", text: "", annotations: [] } },
    ...parts,
    { type: "response.output_text.done", content_index: 0, text },
  ])
}

/** Anthropic: thinks, asks to read the note, then says what it holds. */
function claude(json: Json) {
  const read = json.tools?.find((tool: Json) => tool.name === "read")
  const found = JSON.stringify(json.messages).includes("borsuk")
  const block = (index: number, content_block: Json, ...deltas: Json[]) => [
    { type: "content_block_start", index, content_block },
    ...deltas.map(delta => ({ type: "content_block_delta", index, delta })),
    { type: "content_block_stop", index },
  ]
  const [name] = Object.keys(read?.input_schema.properties ?? {}).filter(key => /path/i.test(key))
  const args = JSON.stringify({ [name]: join(root, "test", "workspace", "note.txt") })
  const thought = { type: "thinking", thinking: "", signature: "" }
  const asks = Boolean(read) && !found
  return sse([
    { type: "message_start", message: { id: "msg_c", usage: { input_tokens: 40, cache_read_input_tokens: 60, output_tokens: 0 } } },
    ...block(0, thought, { type: "thinking_delta", thinking: "Zajrzę do pliku." }, { type: "signature_delta", signature: "podpis" }),
    ...(asks
      ? block(1, { type: "tool_use", id: "toolu_1", name: "read", input: {} }, { type: "input_json_delta", partial_json: args })
      : block(1, { type: "text", text: "" }, { type: "text_delta", text: "Hasło to " }, { type: "text_delta", text: "borsuk." })),
    { type: "message_delta", delta: { stop_reason: asks ? "tool_use" : "end_turn" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ])
}

/** Console and ChatGPT: asks to read the note, then says what it holds. Some model names answer with a refusal. */
const upstream = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(request) {
    const bytes = Buffer.from(await request.arrayBuffer())
    const json: Json = JSON.parse(
      (request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes).toString(),
    )
    const path = new URL(request.url).pathname
    calls.push({ path, headers: request.headers, json })
    if (path.startsWith("/anthropic/")) return claude(json)
    const reset = Math.floor(Date.now() / 1000) + 3600
    if (json.model === "over-budget")
      return Response.json(
        { type: "error", error: { type: "BudgetLimitError", message: "Budget" }, metadata: { coverage: "all" } },
        { status: 429 },
      )
    if (json.model === "over-limit")
      return Response.json({ error: { type: "usage_limit_reached", message: "Limit", resets_at: reset } }, { status: 429 })
    if (json.model === "over-limit-in-stream") {
      const error = { code: "subscription_sharing_usage_limit_exceeded", message: "Limit" }
      return sse([{ type: "response.failed", response: { id: "resp_1", status: "failed", error } }])
    }
    if (json.prompt) return Response.json({ data: [{ b64_json: PNG }], usage: { input_tokens: 5, output_tokens: 6 } })
    const read = json.tools?.find((tool: Json) => tool.name === "read")
    if (!read) return say("Hasło dnia")
    const result = json.input.findLast((item: Json) => item.type === "function_call_output")
    if (result) return say(JSON.stringify(result.output).includes("borsuk") ? "Hasło to borsuk." : "Nie wiem.")
    const [name] = Object.keys(read.parameters.properties).filter(key => /path/i.test(key))
    const args = JSON.stringify({ [name]: join(root, "test", "workspace", "note.txt") })
    return answer({ type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: args, status: "completed" }, [
      { type: "response.function_call_arguments.delta", delta: args.slice(0, 9) },
      { type: "response.function_call_arguments.delta", delta: args.slice(9) },
      { type: "response.function_call_arguments.done", arguments: args },
    ])
  },
})

async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  return port
}

async function until<T>(what: string, check: () => Promise<T | undefined | false>) {
  for (let tries = 0; tries < 300; tries++) {
    const value = await check().catch(() => undefined)
    if (value) return value
    await Bun.sleep(200)
  }
  throw new Error(`Timed out: ${what}`)
}

/** An OpenCode server with a home of its own and no way out to the internet. */
async function opencode(name: string, config: Json) {
  const home = join(root, name)
  const workspace = join(home, "workspace")
  await mkdir(workspace, { recursive: true })
  await mkdir(join(home, "config", "opencode"), { recursive: true })
  const write = (value: Json) => writeFile(join(home, "config", "opencode", "opencode.json"), JSON.stringify(value))
  await write(config)
  const port = await freePort()
  const password = "fixture"
  const log = Bun.file(join(home, "server.log"))
  const server = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH!,
      HOME: home,
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      XDG_CONFIG_HOME: join(home, "config"),
      XDG_DATA_HOME: join(home, "data"),
      XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache"),
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "localhost,127.0.0.1",
    },
    stdout: log,
    stderr: log,
  })
  const api = async (path: string, body?: Json) => {
    const response = await fetch(`http://127.0.0.1:${port}/api${path}`, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: `Basic ${btoa(`opencode:${password}`)}`,
        "x-opencode-directory": workspace,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body && JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) throw new Error(`${path}: ${response.status} ${text.slice(0, 500)}`)
    return text ? (JSON.parse(text) as Json) : {}
  }
  await until(`${name} starts`, () => api("/info"))
  return { api, write, workspace, stop: () => (server.kill(), server.exited), log: () => log.text() }
}

const step = (text: string) => console.log(`✓ ${text}`)
const servers: Awaited<ReturnType<typeof opencode>>[] = []

try {
  // What models.dev would say about a provider that nobody has connected yet.
  const anthropicProvider = {
    info: {
      id: "anthropic",
      name: "Anthropic",
      activation: "auto",
      package: "@opencode/ai/providers/anthropic",
      settings: { baseURL: `${upstream.url}anthropic/v1` },
    },
    models: [
      {
        id: "claude-test",
        modelID: "claude-test",
        providerID: "anthropic",
        name: "Claude Test",
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        limit: { context: 200_000, output: 16_000 },
        variants: [{ id: "high", settings: { thinking: { type: "enabled", budgetTokens: 4000 } } }],
        time: { released: 0 },
        cost: [],
        status: "active",
        enabled: true,
      },
    ],
  }
  // ChatGPT's address can't be configured, so a small plugin in the same process points it here.
  const redirect = join(root, "redirect")
  await mkdir(redirect, { recursive: true })
  await writeFile(
    join(redirect, "index.ts"),
    `export default { id: "redirect", async setup(ctx) {
      await ctx.provider.transform(editor => editor.add(${JSON.stringify(anthropicProvider)}))
      const real = globalThis.fetch
      if (real.redirected) return
      globalThis.fetch = Object.assign((input, init) => real(typeof input === "string"
        ? input.replace("https://chatgpt.com/", ${JSON.stringify(upstream.url.href)}) : input, init), real, { redirected: true })
    } }`,
  )
  await writeFile(join(redirect, "package.json"), '{"name":"redirect","type":"module","exports":{".":"./index.ts"}}')

  const port = await freePort()
  const keysDirectory = join(root, "keys")
  const configFile = join(root, "gateway.json")
  await mkdir(keysDirectory)
  await writeFile(join(keysDirectory, "console-test"), CONSOLE_KEY)
  const keyHash = (key: string) => `sha256:${createHash("sha256").update(key).digest("hex")}`
  const gateway: Json = {
    accounts: {
      chatgpt: { type: "connection", integration: "openai" },
      console: { type: "key", baseURL: `${upstream.url}openai/v1` },
    },
    clients: {
      test: { keyHash: keyHash(KEYS.test), accounts: ["console"] },
      admin: { keyHash: keyHash(KEYS.admin), accounts: ["chatgpt"] },
    },
    connectedProviders: { except: [] },
    models: [
      { id: "szybki", name: "Szybki", sources: ["chatgpt/gpt-5.5", "console/gpt-5.5"] },
      { id: "budzet", sources: ["console/over-budget"] },
      { id: "limit", sources: ["chatgpt/over-limit"] },
      { id: "limit2", sources: ["chatgpt/over-limit-in-stream"] },
      { id: "claude", name: "Claude", effort: "high", sources: ["anthropic/claude-test"] },
      { id: "obrazki", name: "Obrazki", type: "image", sources: ["chatgpt/gpt-image-2", "console/gpt-image-2"] },
    ],
  }
  await writeFile(configFile, JSON.stringify(gateway))

  const adminWorkspace = join(root, "admin", "workspace")
  const plugin = { package: resolve(import.meta.dir, ".."), options: { directory: adminWorkspace, port, configFile, keysDirectory } }
  const adminConfig = { plugins: [redirect, plugin], experimental: { location_idle_timeout: false } }
  const admin = await opencode("admin", adminConfig)
  servers.push(admin)
  const url = `http://127.0.0.1:${port}`
  await until("the gateway answers", async () => {
    await admin.api("/plugin")
    return (await fetch(`${url}/healthz`)).ok
  })
  step("the plugin loads in OpenCode and listens")

  const value = {
    type: "oauth",
    methodID: "chatgpt-browser",
    access: ACCESS,
    refresh: "fake-refresh",
    expires: Date.now() + 24 * 3600 * 1000,
    metadata: { accountID: "acc_fake" },
  }
  await admin.api("/credential", { integrationID: "openai", label: "Fake", value, activate: true })

  const provider = (key: string) => ({
    package: "@opencode/ai/providers/openai-compatible/responses",
    settings: { baseURL: `${url}/v1`, apiKey: key },
    discovery: { format: "openrouter" },
  })
  const client = await opencode("test", {
    model: "home/szybki",
    providers: {
      home: {
        ...provider(KEYS.test),
        name: "Dom",
        models: {
          szybki: { name: "Szybki" },
          obrazki: { name: "Obrazki", type: "image", package: "@opencode/ai/providers/openai-compatible/images" },
        },
      },
      admin: provider(KEYS.admin),
    },
    experimental: { image_generate: { model: "home/obrazki" } },
  })
  servers.push(client)
  await writeFile(join(client.workspace, "note.txt"), NOTE)

  const models = await until("the models are discovered", async () => {
    const { data } = await client.api("/model")
    const ids = (data as Json[]).filter(model => ["home", "admin"].includes(model.providerID))
    return ids.some(model => model.providerID === "admin") && ids.some(model => model.id === "budzet") && ids
  })
  const ids = (providerID: string) => models.filter(model => model.providerID === providerID).map(model => model.id).sort()
  assert.deepEqual(ids("home").filter(id => id !== "obrazki"), ["budzet", "claude", "szybki"])
  assert.deepEqual(ids("admin"), ["claude", "limit", "limit2", "szybki"])
  const fast = models.find(model => model.providerID === "home" && model.id === "szybki")!
  assert.equal(fast.name, "Szybki")
  assert.ok(fast.capabilities.input.includes("image"), "the model takes images")
  assert.ok(fast.capabilities.tools && fast.limit.context > 100_000 && fast.variants.length > 1)
  step(`discovery lists each client's own models, with limits (${fast.limit.context}) and efforts (${fast.variants.map((v: Json) => v.id)})`)

  /** Asks in a new session and waits for the end. */
  async function ask(providerID: string, id: string, text: string, files?: Json[]) {
    const before = calls.length
    const { data: session } = await client.api("/session", { model: { providerID, id } })
    await client.api(`/session/${session.id}/prompt`, { text, files })
    await client.api(`/experimental/session/${session.id}/wait`, {})
    const { data: messages } = await client.api(`/session/${session.id}/context`)
    return { messages: messages as Json[], text: JSON.stringify(messages), sent: calls.slice(before) }
  }

  const image = { uri: `data:image/png;base64,${PNG}`, name: "obrazek.png" }
  const chat = await ask("home", "szybki", "Co jest w note.txt?", [image])
  assert.match(chat.text, /Hasło to borsuk\./)
  const turns = chat.sent.filter(call => call.json.tools?.length)
  assert.equal(turns.length, 2, "one request before the tool ran and one after")
  for (const call of chat.sent) {
    assert.equal(call.path, "/openai/v1/responses")
    assert.equal(call.headers.get("authorization"), `Bearer ${CONSOLE_KEY}`)
    assert.equal(call.json.model, "gpt-5.5")
  }
  assert.match(JSON.stringify(turns[0].json.input), /"type":"input_image","image_url":"data:image\/png;base64,/)
  assert.match(JSON.stringify(turns[1].json.input), /function_call_output.*borsuk/)
  assert.ok(turns[0].headers.get("x-opencode-session"))
  assert.equal(turns[0].headers.get("x-opencode-session"), turns[1].headers.get("x-opencode-session"))
  step("a conversation with an image and a tool call goes through with the client's own Console key")

  const own = await ask("admin", "szybki", "Co jest w note.txt?", [image])
  assert.match(own.text, /Hasło to borsuk\./)
  for (const call of own.sent) {
    assert.equal(call.path, "/backend-api/codex/responses")
    assert.equal(call.headers.get("authorization"), `Bearer ${ACCESS}`)
    assert.equal(call.headers.get("chatgpt-account-id"), "acc_fake")
    assert.equal(call.headers.get("content-encoding"), "zstd")
    assert.equal(call.json.store, false)
    assert.equal(call.json.max_output_tokens, undefined)
  }
  step("the same one goes through the ChatGPT sign-in that OpenCode keeps, for a client that may use it")

  const overview = async () => {
    const { data, output } = await admin.api("/rpc/gateway/overview", { input: {} })
    return (output ?? data?.output ?? data) as Json
  }
  const anthropic = async () => (await overview()).accounts.find((account: Json) => account.id === "anthropic")
  assert.equal((await anthropic()).ready, false, "nobody has connected it yet")
  assert.match((await ask("home", "claude", "Cześć")).text, /Konto Anthropic nie jest połączone\. Daj znać administratorowi\./)

  await admin.api("/credential", {
    integrationID: "anthropic",
    label: "Fake",
    value: { type: "key", key: CLAUDE_KEY },
    activate: true,
  })
  await until("the connected provider is an account", async () => (await anthropic()).ready)
  const thinking = await ask("home", "claude", "Co jest w note.txt?", [image])
  assert.match(thinking.text, /Hasło to borsuk\./)
  assert.match(thinking.text, /Zajrzę do pliku\./)
  const [asked, answered] = thinking.sent.filter(call => call.json.tools?.length)
  assert.equal(asked.path, "/anthropic/v1/messages")
  assert.equal(asked.headers.get("x-api-key"), CLAUDE_KEY)
  assert.equal(asked.json.thinking.budget_tokens, 4000)
  assert.match(JSON.stringify(asked.json.messages), /"type":"image","source":{"type":"base64"/)
  assert.match(JSON.stringify(answered.json.messages), /"thinking":"Zajrzę do pliku\.","signature":"podpis".*"tool_use_id":"toolu_1".*borsuk/)
  step("a provider that isn't on the list works for the family as soon as the admin connects it, with its signed thoughts")

  for (const [providerID, id, message] of [
    ["home", "budzet", /Wykorzystano limit wydatków na modele\. Spróbuj ponownie później\./],
    ["admin", "limit", /Wykorzystano limit konta ChatGPT\. Odnowi się (dziś|jutro) o \d\d:\d\d\./],
    ["admin", "limit2", /Wykorzystano limit konta ChatGPT\. Spróbuj ponownie później\./],
  ] as const) {
    const { messages, text, sent } = await ask(providerID, id, "Cześć")
    const { error } = messages.filter(message => message.error).at(-1)!
    assert.match(text, message)
    assert.match(error.message, new RegExp(`^${message.source}$`), "shown without anything around it")
    assert.equal(sent.filter(call => call.json.tools?.length).length, 1, "asked once, without retries")
    step(`a used-up limit shows once, in Polish: "${error.message}" (${error.type})`)
  }

  const before = calls.length
  // This endpoint runs outside the project, where OpenCode is still loading the providers.
  const drawn = await until("the image model is ready", () =>
    client.api("/experimental/generate/image", {
      model: { providerID: "home", id: "obrazki" },
      prompt: "Borsuk w ogrodzie",
    }),
  )
  assert.ok(JSON.stringify(drawn).includes(PNG), "the picture comes back")
  assert.deepEqual(calls.slice(before).map(call => [call.path, call.json.model, call.json.response_format]), [
    ["/openai/v1/images/generations", "gpt-image-2", undefined],
  ])
  step("an image is generated")

  // Changed options make OpenCode load the plugin again, on the same port.
  const loads = async () => (await admin.log()).split("[gateway] config loaded").length - 1
  const loaded = await loads()
  const again = { ...plugin, options: { ...plugin.options, note: "changed" } }
  await admin.write({ ...adminConfig, plugins: [redirect, again] })
  await until("the plugin loads again", async () => (await loads()) > loaded)
  assert.match((await ask("home", "szybki", "Jeszcze raz")).text, /borsuk/)
  const { data: plugins } = await admin.api("/plugin")
  const state = (plugins as Json[]).find(entry => entry.id === "gateway")?.state
  assert.equal(state?.status, "active", JSON.stringify(state))
  step("the gateway survives a reload of the plugin")

  delete gateway.clients.test
  await writeFile(configFile, JSON.stringify(gateway))
  const refused = await ask("home", "szybki", "A teraz?")
  assert.match(refused.text, /Ten klucz dostępu nie działa\. Poproś administratora o nowy\./)
  assert.equal(refused.sent.length, 0)
  step("a removed client is refused at once")

  const log = await admin.log()
  for (const secret of [KEYS.test, KEYS.admin, CONSOLE_KEY, ACCESS, CLAUDE_KEY, "borsuk", "note.txt"])
    assert.ok(!log.includes(secret), `the log holds ${secret}`)
  await writeFile(join(root, "gateway.log"), log.split("\n").filter(line => line.includes("[gateway]")).join("\n"))
  console.log(await readFile(join(root, "gateway.log"), "utf8"))
  step("no key and no text reached the log")
} catch (error) {
  for (const server of servers) console.error((await server.log()).split("\n").slice(-40).join("\n"))
  throw error
} finally {
  await Promise.all(servers.map(server => server.stop()))
  await upstream.stop(true)
  if (keep) console.log(`Kept ${root}`)
  else await rm(root, { recursive: true, force: true })
}
