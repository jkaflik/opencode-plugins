import type { Plugin } from "@opencode/plugin"
import { afterEach, beforeEach, expect, spyOn } from "bun:test"
import { createHash } from "node:crypto"
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { zstdDecompressSync } from "node:zlib"
import plugin from "../src/index"

/** Everything that must never reach the log. */
export const SECRETS = {
  family: "client-key-of-the-family",
  admin: "client-key-of-the-admin",
  familyConsole: "console-key-of-the-family",
  adminConsole: "console-key-of-the-admin",
  chatgpt: "access-token-of-the-admin",
  opencode: "access-token-of-opencode",
  signing: "secret-that-signs-keys",
  sharedConsole: "console-key-for-everyone",
  provider: "key-of-a-connected-provider",
  text: "a-private-sentence",
}

export const keyHash = (key: string) => `sha256:${createHash("sha256").update(key).digest("hex")}`

export const CONSOLE = "https://console.test/openai/v1"
export const GO = "https://go.test/openai/v1"
export const CODEX = "https://chatgpt.com/backend-api/codex"
export const OPENAI = "https://api.openai.com/v1"

/** "family" may only spend its own Console key; "admin" may use the ChatGPT sign-in as well. */
export const config = () => ({
  accounts: {
    chatgpt: { type: "connection", integration: "openai" },
    console: { type: "key", baseURL: CONSOLE },
  } as Record<string, object>,
  clients: {
    family: { keyHash: keyHash(SECRETS.family), accounts: ["console"] },
    admin: { keyHash: keyHash(SECRETS.admin), accounts: ["chatgpt", "console"] },
  } as Record<string, object>,
  models: [
    { id: "szybki", name: "Szybki", sources: ["chatgpt/gpt-fast", "console/gpt-fast"] },
    { id: "prywatny", name: "Prywatny", sources: ["chatgpt/gpt-private"] },
    { id: "obrazki", name: "Obrazki", type: "image", sources: ["chatgpt/gpt-image-2", "console/gpt-image-2"] },
  ] as Record<string, unknown>[],
})

export interface Call {
  readonly url: string
  readonly headers: Headers
  readonly signal: AbortSignal
  readonly text: string
  readonly json: Record<string, any>
  readonly form: () => Promise<FormData>
}

const reply = (): Response | Promise<Response> => sse({ type: "response.completed", response: { usage: {} } })

/** The world outside the gateway: every request that isn't to this machine lands here. */
export const upstream = {
  calls: [] as Call[],
  /** Hosts that refuse the connection. */
  down: new Set<string>(),
  reply: reply as (call: Call) => Response | Promise<Response>,
  hosts: () => upstream.calls.map(call => new URL(call.url).host),
}

export const sse = (...events: object[]) =>
  new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  })

export const failure = (status: number, body: object, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers })

export const logs: string[] = []
const cleanups: (() => unknown)[] = []
const realFetch = globalThis.fetch

/**
 * Puts the fake world around every test of a file. Each file calls it, because hooks belong to the file that registers
 * them: without it a test would reach the real providers, so `start` refuses to run.
 */
export function harness() {
  beforeEach(() => {
    logs.length = 0
    for (const method of ["log", "error"] as const) {
      const spy = spyOn(console, method).mockImplementation((...line: unknown[]) => void logs.push(line.join(" ")))
      cleanups.push(() => spy.mockRestore())
    }
    upstream.calls = []
    upstream.down.clear()
    upstream.reply = reply
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      development: false,
      async fetch(request) {
        const bytes = Buffer.from(await request.arrayBuffer())
        const plain = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes
        const json = () => (request.headers.get("content-type") === "application/json" ? JSON.parse(plain.toString()) : {})
        const call: Call = {
          url: request.headers.get("x-test-url")!,
          headers: request.headers,
          signal: request.signal,
          text: plain.toString(),
          json: json(),
          form: () => new Response(plain, { headers: request.headers }).formData() as Promise<FormData>,
        }
        upstream.calls.push(call)
        return upstream.reply(call)
      },
    })
    const outside = async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input)
      if (url.hostname === "127.0.0.1") return realFetch(input, init)
      if (upstream.down.has(url.host)) throw Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" })
      const headers = new Headers(init?.headers)
      headers.set("x-test-url", url.href)
      return realFetch(server.url, { ...init, headers })
    }
    globalThis.fetch = Object.assign(outside, { preconnect: realFetch.preconnect })
    cleanups.push(() => {
      globalThis.fetch = realFetch
      return server.stop(true)
    })
  })

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    for (const secret of Object.values(SECRETS)) expect(logs.join("\n")).not.toContain(secret)
  })
}

export async function freePort() {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
  const port = probe.port!
  await probe.stop(true)
  return port
}

export type Credential = Awaited<ReturnType<Plugin.Context["integration"]["connection"]["resolve"]>>

export const signIn = (methodID: string, metadata?: Record<string, unknown>) =>
  ({ type: "oauth", methodID, access: SECRETS.chatgpt, refresh: "unused", expires: 0, metadata }) as Credential

/** Starts the plugin in a fake OpenCode, with its config, keys and port in a fresh directory. */
export async function start(settings = config()) {
  if (globalThis.fetch === realFetch) throw new Error("Call harness() at the top of this test file")
  const directory = await mkdtemp(join(tmpdir(), "opencode-gateway-"))
  cleanups.push(() => rm(directory, { recursive: true }))
  const configFile = join(directory, "config.json")
  const keysDirectory = join(directory, "keys")
  const stateDirectory = join(directory, "state")
  await mkdir(keysDirectory)
  const writeConfig = (value: object | string) =>
    writeFile(configFile, typeof value === "string" ? value : JSON.stringify(value))
  const writeKey = (account: string, client: string, key: string) =>
    writeFile(join(keysDirectory, `${account}-${client}`), key)
  await writeConfig(settings)
  await writeKey("console", "family", `${SECRETS.familyConsole}\n`)
  await writeKey("console", "admin", SECRETS.adminConsole)

  const port = await freePort()
  const openai = {
    credential: signIn("chatgpt-browser") as Credential | Error,
    connected: true,
  }
  const opencode = {
    credential: { ...signIn("device"), access: SECRETS.opencode } as Credential | Error,
    connected: true,
  }
  const signIns: Record<string, typeof openai> = { openai, opencode }
  /** The methods the plugin registered, called as an app calls them. */
  const rpc = {
    handlers: {} as Record<string, (input: object, context: object) => Promise<any>>,
    async call(method: string, input: object = {}) {
      const error = (type: string, message: string, data: object) => ({ type, message, data })
      const output = await rpc.handlers[method](input, { error })
      // OpenCode refuses anything that isn't plain JSON, such as a field that is undefined.
      expect(output).toStrictEqual(JSON.parse(JSON.stringify(output)))
      return output
    },
    /** What the free models answer. */
    free: async (): Promise<unknown> => ({ text: "działa" }),
  }
  const catalog = { available: [] as object[], all: [] as object[], providers: [] as object[] }
  const ctx = {
    app: { name: "cli", channel: "test", version: "1.2.3" },
    location: { directory },
    options: { directory, port, configFile, keysDirectory, stateDirectory } as Record<string, unknown>,
    rpc: { register: async (_: object, handlers: typeof rpc.handlers) => void (rpc.handlers = handlers) },
    experimental: { generate: { text: () => rpc.free() } },
    integration: {
      connection: {
        active: async (id: string) => (signIns[id]?.connected ? { id } : undefined),
        resolve: async ({ id }: { id: string }) => {
          const { credential } = signIns[id]
          if (credential instanceof Error) throw credential
          return credential
        },
      },
    },
    model: {
      list: async () => ({ location: { directory }, data: catalog.available }),
      transform: async (read: (editor: object) => void) => {
        const models = new Map(catalog.all.map(model => [(model as { id: string }).id, model]))
        const others = catalog.providers.map(provider => ({ provider, models: new Map() }))
        read({ provider: { list: () => [{ provider: { id: "openai" }, models }, ...others] } })
      },
    },
  }
  const setup = async (options: Record<string, unknown> = {}) => {
    const cleanup = await plugin.setup({ ...ctx, options: { ...ctx.options, ...options } } as unknown as Plugin.Context)
    if (cleanup) cleanups.push(cleanup)
    return cleanup
  }
  const url = `http://127.0.0.1:${port}`
  const send = (client: keyof typeof SECRETS | undefined, path: string, body?: object | FormData, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    if (client) headers.set("authorization", `Bearer ${SECRETS[client]}`)
    if (body && !(body instanceof FormData)) headers.set("content-type", "application/json")
    return fetch(`${url}${path}`, {
      method: body ? "POST" : "GET",
      body: body instanceof FormData ? body : body && JSON.stringify(body),
      ...init,
      headers,
    })
  }
  return { directory, url, port, ctx, openai, opencode, signIns, catalog, setup, send, writeConfig, writeKey, keysDirectory, stateDirectory, configFile, rpc }
}

/** The gateway with its plugin already running. */
export async function started(settings = config()) {
  const gateway = await start(settings)
  await gateway.setup()
  return gateway
}

/** Checks a refusal: its status, a Polish message that OpenCode shows as it is, and whether it may try again. */
export async function refused(response: Response, status: number, code: string, message: string | RegExp) {
  const { error } = (await response.json()) as { error: { code: string; message: string } }
  expect({ status: response.status, code: error.code }).toEqual({ status, code })
  if (typeof message === "string") expect(error.message).toBe(message)
  else expect(error.message).toMatch(message)
  return { retry: response.headers.get("x-should-retry") !== "false" }
}

export async function until(done: () => boolean) {
  for (let tries = 0; tries < 200 && !done(); tries++) await Bun.sleep(5)
  expect(done()).toBe(true)
}
