import type { Plugin } from "@opencode/plugin"
import { findClient, type Account, type Client, type Config, type ConfigFile } from "./config"
import { object, parseObject, type Json } from "./json"
import { allowedTargets, listModels, type Catalog } from "./models"
import { errorCode, Refusal, refusalFor, refusals } from "./refusal"
import { readUsage, relay } from "./relay"
import { upstreamRequest, type Endpoint, type Payload } from "./upstream"

export const MAX_BODY = 40 * 1024 * 1024

const ENDPOINTS: Readonly<Record<string, Endpoint | undefined>> = {
  "/v1/responses": "responses",
  "/v1/chat/completions": "chat/completions",
  "/v1/images/generations": "images/generations",
  "/v1/images/edits": "images/edits",
}

// The rest stays behind: encoding and length describe bytes fetch has already unpacked, and limits are the account's.
const ANSWER_HEADERS = ["content-type", "retry-after", "retry-after-ms", "x-request-id", "x-should-retry"]

/** One line per request. It never holds a key, or anything from a body but the model's name. */
class LogLine {
  private readonly started = performance.now()
  private readonly fields: Record<string, string | number | undefined> = {}

  set(fields: LogLine["fields"]) {
    Object.assign(this.fields, fields)
  }

  /** Writes the line for an answer that is complete. A streamed one is written when it ends. */
  write(status: number) {
    const text = Object.entries({ ...this.fields, status, ms: Math.round(performance.now() - this.started) })
      .filter(([, value]) => value !== undefined)
      .map(([name, value]) => `${name}=${value}`)
    console.log(`[gateway] ${text.join(" ")}`)
  }

  answer(response: Response) {
    this.write(response.status)
    return response
  }
}

async function readPayload(request: Request): Promise<Payload> {
  if (Number(request.headers.get("content-length")) > MAX_BODY) throw refusals.tooLarge()
  const bytes = await request.arrayBuffer()
  if (bytes.byteLength > MAX_BODY) throw refusals.tooLarge()
  const type = request.headers.get("content-type") ?? ""
  if (!type.startsWith("multipart/form-data")) return object(JSON.parse(new TextDecoder().decode(bytes)))
  return new Response(bytes, { headers: { "content-type": type } }).formData()
}

function answerHeaders(headers: Headers) {
  const kept = new Headers()
  for (const name of ANSWER_HEADERS) {
    const value = headers.get(name)
    if (value) kept.set(name, value)
  }
  return kept
}

export interface Gateway {
  readonly ctx: Pick<Plugin.Context, "app" | "integration">
  readonly config: ConfigFile
  readonly keysDirectory: string
  readonly catalog: Catalog
}

export function createHandler(gateway: Gateway) {
  async function forward(request: Request, endpoint: Endpoint, config: Config, client: Client, log: LogLine) {
    const payload = await readPayload(request).catch(error => {
      throw error instanceof Refusal ? error : refusals.invalidBody()
    })
    const name = payload instanceof FormData ? payload.get("model") : payload.model
    const model = typeof name === "string" ? config.models.get(name) : undefined
    log.set({ model: model?.id ?? JSON.stringify(String(name).slice(0, 80)) })
    // Only names from the config count. A provider's own model ID or an "account/model" gets the same answer as a typo.
    if (!model || (model.type === "image") !== endpoint.startsWith("images/")) throw refusals.unknownModel()
    const targets = allowedTargets(model, client).filter(
      // ChatGPT sign-ins only speak the Responses API.
      target => endpoint !== "chat/completions" || config.accounts.get(target.account)?.type === "key",
    )
    if (targets.length === 0) throw refusals.unknownModel()

    const failed: string[] = []
    for (const target of targets) {
      const account = config.accounts.get(target.account)!
      log.set({ target: `${target.account}/${target.model}` })
      const { url, ...init } = await upstreamRequest({
        ctx: gateway.ctx,
        keysDirectory: gateway.keysDirectory,
        client: client.name,
        target,
        account,
        endpoint,
        payload,
        headers: request.headers,
      })
      const options: BunFetchRequestInit = {
        ...init,
        method: "POST",
        // The person leaving ends the request upstream too. OpenCode has its own limits on how long it waits, so Bun's
        // five minutes stay off.
        signal: request.signal,
        timeout: false,
        // Following a redirect would carry the key somewhere else.
        redirect: "error",
      }
      const response = await fetch(url, options).catch((error: { code?: unknown }) => String(error.code ?? "unreachable"))
      if (request.signal.aborted) {
        log.set({ closed: "client" })
        return log.answer(new Response(null, { status: 499 }))
      }
      if (typeof response !== "string") {
        if (response.ok && response.body) return stream(response, account, request.signal, log)
        const body = await response.text().catch(() => "")
        const details = parseObject(body)
        const { status, headers } = response
        const refusal = refusalFor(account.type, { status, body: details, headers })
        if (refusal || status < 500 || target === targets.at(-1)) {
          log.set({ upstream: status, code: errorCode(details) })
          if (refusal) throw refusal
          return log.answer(new Response(body, { status, headers: answerHeaders(headers) }))
        }
      }
      failed.push(`${target.account}:${typeof response === "string" ? response : response.status}`)
      log.set({ failed: failed.join(",") })
    }
    throw refusals.unreachable()
  }

  function stream(response: Response, account: Account, signal: AbortSignal, log: LogLine) {
    const rewrite = (event: Json) => {
      const refusal = refusalFor(account.type, { body: event })
      if (!refusal) return undefined
      log.set({ code: errorCode(event), refused: refusal.code })
      return refusal.event(event)
    }
    const body = relay(response.body!, {
      rewrite: response.headers.get("content-type")?.includes("text/event-stream") ? rewrite : undefined,
      end(ending, tail) {
        // Whoever leaves first breaks the other side as well, so the signal tells who it was.
        if (ending !== "done") log.set({ closed: signal.aborted ? "client" : ending })
        log.set(readUsage(tail))
        log.write(response.status)
      },
    })
    return new Response(body, { status: response.status, headers: answerHeaders(response.headers) })
  }

  return async (request: Request, server?: Pick<Bun.Server<unknown>, "timeout">) => {
    const { pathname } = new URL(request.url)
    const config = await gateway.config.read()
    if (pathname === "/healthz") return new Response(config ? "ok" : "no valid config", { status: config ? 200 : 503 })

    const log = new LogLine()
    try {
      if (!config) throw refusals.noConfig()
      const client = await findClient(config, gateway.keysDirectory, request.headers.get("authorization"))
      if (!client) throw refusals.unknownKey()
      log.set({ client: client.name })
      if (pathname === "/v1/models" && request.method === "GET") {
        log.set({ endpoint: "models" })
        return log.answer(Response.json(await listModels(config, client, gateway.catalog)))
      }
      const endpoint = request.method === "POST" ? ENDPOINTS[pathname] : undefined
      if (!endpoint) throw refusals.unknownEndpoint()
      log.set({ endpoint })
      // A model may think for minutes before its first word.
      server?.timeout(request, 0)
      return await forward(request, endpoint, config, client, log)
    } catch (error) {
      if (!(error instanceof Refusal)) console.error(`[gateway] ${error instanceof Error ? error.message : error}`)
      const refusal = error instanceof Refusal ? error : refusals.unreachable()
      log.set({ refused: refusal.code })
      return log.answer(refusal.response())
    }
  }
}
