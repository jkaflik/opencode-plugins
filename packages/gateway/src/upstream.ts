import type { Plugin } from "@opencode/plugin"
import { promisify } from "node:util"
import { zstdCompress } from "node:zlib"
import { readKey, type Account, type Target } from "./config"
import type { Json } from "./json"
import { refusals } from "./refusal"

export type Endpoint = "responses" | "chat/completions" | "images/generations" | "images/edits"
export type Payload = Json | FormData

const compress = promisify(zstdCompress)
const CODEX = "https://chatgpt.com/backend-api/codex"
const OPENAI = "https://api.openai.com/v1"
const CODEX_METHODS = new Set(["chatgpt-browser", "chatgpt-headless"])
// These always answer with image bytes and refuse the field. OpenCode leaves it out for a model with this name, but
// behind the gateway's own name it can't tell.
const NO_RESPONSE_FORMAT = /gpt-image|chatgpt-image/
const SESSION_ID = /^[\w.:-]{1,128}$/

/** The conversation a request belongs to. Both upstreams keep their prompt cache by it. */
function sessionOf(headers: Headers) {
  const valid = (name: string) => {
    const value = headers.get(name)
    return value && SESSION_ID.test(value) ? value : undefined
  }
  const affinity = valid("x-opencode-session")
  return { affinity, thread: valid("x-opencode-session-id") ?? affinity }
}

/** The admin's ChatGPT sign-in, renewed by OpenCode when it runs out. An API key saved there is never used. */
async function signIn(ctx: Pick<Plugin.Context, "integration">, integration: string) {
  const connection = await ctx.integration.connection.active(integration)
  if (!connection) throw refusals.notConnected()
  const credential = await ctx.integration.connection.resolve(connection).catch((error: unknown) => {
    console.error(`[gateway] the ${integration} sign-in can't be renewed: ${error instanceof Error ? error.message : error}`)
    throw refusals.connectionExpired()
  })
  if (credential?.type !== "oauth") throw refusals.notConnected()
  if (credential.methodID === "chatgpt-token-sharing") return { credential, codex: false }
  if (CODEX_METHODS.has(credential.methodID)) return { credential, codex: true }
  throw refusals.notConnected()
}

/** The image edit as JSON with data URLs: the Codex backend takes no multipart form. */
async function formToJson(form: FormData) {
  const body: Json = {}
  const images: Json[] = []
  const url = async (file: File) => {
    const data = Buffer.from(await file.arrayBuffer()).toString("base64")
    return { image_url: `data:${file.type || "image/png"};base64,${data}` }
  }
  for (const [name, value] of form) {
    if (typeof value === "string") body[name] = scalar(value)
    else if (name === "mask") body.mask = await url(value)
    else images.push(await url(value))
  }
  // A prompt may read like a number or `true`, but it's always text.
  return { ...body, prompt: form.get("prompt"), images }
}

function scalar(value: string) {
  if (value === "true" || value === "false") return value === "true"
  return /^\d+$/.test(value) ? Number(value) : value
}

function withModel(payload: Payload, model: string): Payload {
  const drop = NO_RESPONSE_FORMAT.test(model)
  if (!(payload instanceof FormData)) {
    const { response_format, ...rest } = payload
    return drop ? { ...rest, model } : { ...payload, model }
  }
  const form = new FormData()
  for (const [name, value] of payload) if (!drop || name !== "response_format") form.append(name, value)
  form.set("model", model)
  return form
}

/**
 * The request for one target, in the format it came in. Throws the refusal to show when the account isn't ready, which
 * ends the request: a missing key or sign-in never moves on to another account.
 */
export async function upstreamRequest(input: {
  readonly ctx: Pick<Plugin.Context, "app" | "integration">
  readonly keysDirectory: string
  readonly client: string
  readonly target: Target
  readonly account: Account
  readonly endpoint: Endpoint
  readonly payload: Payload
  readonly headers: Headers
}): Promise<{ url: string; headers: Headers; body: string | FormData | Uint8Array<ArrayBuffer> }> {
  const { ctx, account, endpoint, target } = input
  const session = sessionOf(input.headers)
  const payload = withModel(input.payload, target.model)
  const headers = new Headers({
    accept: input.headers.get("accept") ?? "*/*",
    "user-agent": `opencode/${ctx.app.channel}/${ctx.app.version}/${ctx.app.name}`,
  })
  const json = (body: Json) => {
    headers.set("content-type", "application/json")
    return JSON.stringify(body)
  }

  if (account.type === "key") {
    const key = await readKey(input.keysDirectory, target.account, input.client, account.shared)
    if (!key) throw refusals.noKey()
    headers.set("authorization", `Bearer ${key}`)
    if (session.affinity) headers.set("x-opencode-session", session.affinity)
    const url = `${account.baseURL}/${endpoint}`
    return { url, headers, body: payload instanceof FormData ? payload : json(payload) }
  }

  const { credential, codex } = await signIn(ctx, account.integration)
  headers.set("authorization", `Bearer ${credential.access}`)
  // What OpenCode's own OpenAI and ChatGPT plugins send with each kind of sign-in.
  if (session.affinity) headers.set("session-id", session.affinity)
  if (codex) {
    headers.set("originator", "opencode")
    headers.set("x-codex-beta-features", "remote_compaction_v2")
    const accountID = credential.metadata?.accountID
    if (typeof accountID === "string") headers.set("chatgpt-account-id", accountID)
  } else if (session.thread) {
    headers.set("thread-id", session.thread)
    headers.set("x-client-request-id", session.thread)
  }
  const url = `${codex ? CODEX : OPENAI}/${endpoint}`
  if (payload instanceof FormData) return { url, headers, body: codex ? json(await formToJson(payload)) : payload }
  if (endpoint !== "responses") return { url, headers, body: json(payload) }

  // ChatGPT accounts store nothing, refuse an output limit, and take a body over about 1 MiB only compressed.
  const { max_output_tokens, ...body } = payload
  const compressed = await compress(json({ ...body, store: false }))
  headers.set("content-encoding", "zstd")
  return { url, headers, body: new Uint8Array(compressed) }
}
