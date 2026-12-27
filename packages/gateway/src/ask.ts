import type { Plugin } from "@opencode/plugin"
import type { Client, Config } from "./config"
import type { HealthBook } from "./health"
import { parseObject } from "./json"
import type { Keys } from "./keys"
import type { Catalog } from "./models"
import { askProvider } from "./provider"
import { errorCode, Refusal, refusalFor, refusals, voiceOf } from "./refusal"
import { openingOf } from "./relay"
import { nameOf, type Effort, type Source } from "./settings"
import { fitted, upstreamRequest, type Endpoint, type Payload } from "./upstream"

export interface Gateway {
  readonly ctx: Pick<Plugin.Context, "app" | "integration">
  readonly keys: Keys
  readonly health: HealthBook
}

export interface Request {
  readonly config: Config
  readonly client: Client
  readonly catalog: Catalog
  readonly endpoint: Endpoint
  readonly payload: Payload
  readonly headers: Headers
  readonly effort?: Effort
  readonly signal: AbortSignal
}

/** What came of asking one source. A `refusal` is worth trying the next one, and `note` says in the log what it was. */
export type Outcome =
  | { readonly answer: Response }
  | { readonly refusal: Refusal; readonly note: string; readonly code?: string; readonly answer?: Response }

// Codes that say the provider is in trouble, not the request.
const TROUBLE = /server_error|overloaded|unavailable|rate_limit|internal|timeout/i

/**
 * Asks one source. An answer that is wrong because of the request comes back as it is, because nobody else would take
 * it either. `waitForStart` also looks at the beginning of a stream, where some providers refuse.
 */
export async function askSource(gateway: Gateway, source: Source, request: Request, waitForStart: boolean): Promise<Outcome> {
  const { config, catalog, signal } = request
  const account = config.accounts.get(source.account)!
  if (account.type === "direct") throw new Error(`${source.account} has no address to ask`)
  const started = performance.now()
  const failed = (refusal: Refusal, note: string, more: { code?: string; answer?: Response } = {}): Outcome => {
    gateway.health.note(source, refusal)
    return { refusal, note, ...more }
  }

  // Nothing happened to it, so there is nothing to remember: it only waits for the admin.
  if (account.type === "provider" && !account.connected)
    return { refusal: refusals.notConnected(account.name), note: "disconnected" }

  const info = catalog.find(account, source.model)
  // Another provider may call it something else.
  const own = info?.providerID === account.provider ? info : undefined
  const { endpoint, payload, effort } = request
  const fitting = { source, endpoint, payload, effort, efforts: info?.variants.map(variant => variant.id) }

  let response: Response
  try {
    if (account.type === "provider") {
      if (!own || !catalog.own.includes(own)) throw refusals.unknownModel()
      response = await askProvider(
        gateway.ctx,
        catalog,
        account,
        own,
        fitted({ ...fitting, account }),
        request.headers,
        signal,
        request.client.name,
      )
    } else {
      const { url, ...init } = await upstreamRequest({
        ...fitting,
        account,
        ctx: gateway.ctx,
        keys: gateway.keys,
        client: request.client.name,
        headers: request.headers,
        modelID: own?.modelID,
        extra: own?.body,
      })
      const options: BunFetchRequestInit = {
        ...init,
        method: "POST",
        // The person leaving ends the request upstream too. OpenCode has its own limits on how long it waits, so Bun's
        // five minutes stay off.
        signal,
        timeout: false,
        // Following a redirect would carry the key somewhere else.
        redirect: "error",
      }
      response = await fetch(url, options)
    }
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof Refusal) return failed(error, error.code)
    return failed(refusals.unreachable(), String((error as { code?: unknown }).code ?? "unreachable"))
  }

  if (response.ok && response.body) {
    const ms = Math.round(performance.now() - started)
    if (!waitForStart || !response.headers.get("content-type")?.includes("text/event-stream")) {
      gateway.health.note(source, { ms })
      return { answer: response }
    }
    const { failure, body } = await openingOf(response.body)
    signal.throwIfAborted()
    const answer = new Response(body, { status: response.status, headers: response.headers })
    const code = failure && errorCode(failure)
    const refusal =
      failure && (refusalFor(voiceOf(account), { body: failure }) ?? (TROUBLE.test(code ?? "") ? refusals.unreachable() : undefined))
    if (refusal) return failed(refusal, code ?? refusal.code, { code, answer })
    gateway.health.note(source, { ms })
    return { answer }
  }

  const text = await response.text().catch(() => "")
  signal.throwIfAborted()
  const body = parseObject(text)
  const { status, headers } = response
  const code = errorCode(body)
  const answer = new Response(text, { status, headers })
  const refusal = refusalFor(voiceOf(account), { status, body, headers })
  if (refusal) return failed(refusal, String(status), { code })
  if (status >= 500 || status === 429) return failed(refusals.unreachable(), String(status), { code, answer })
  return { answer }
}

/** Whether the next source may stand in for one that refused. After a limit it may cost money, so the admin decides. */
export const mayMoveOn = ({ reason }: Refusal, pastLimit: boolean) =>
  reason !== undefined && (pastLimit || (reason !== "limit" && reason !== "credit"))

/** What to say when no source answered: why the first of them didn't, unless it only waits for the admin. */
export const tellingOf = <T extends { readonly refusal: Refusal }>(failures: readonly T[]) =>
  failures.find(({ refusal }) => refusal.reason !== "account") ?? failures[0]

const WORD = "Napisz jedno słowo: działa"

/** Asks a source for one word, to see whether it works. */
export async function checkSource(gateway: Gateway, source: Source, request: Pick<Request, "config" | "client" | "catalog">) {
  const signal = AbortSignal.timeout(60_000)
  const started = performance.now()
  const input = [{ type: "message", role: "user", content: [{ type: "input_text", text: WORD }] }]
  const outcome = await askSource(
    gateway,
    source,
    {
      ...request,
      endpoint: "responses",
      // ChatGPT sign-ins need the instructions, and take only streams.
      payload: { instructions: WORD, input, stream: true, store: false },
      headers: new Headers({ accept: "text/event-stream" }),
      effort: "low",
      signal,
    },
    true,
  ).catch((error: unknown) => {
    if (!signal.aborted) throw error
    return { refusal: refusals.unreachable(), note: "timeout" }
  })
  if ("refusal" in outcome) return gateway.health.note(source, outcome.refusal)
  const text = await outcome.answer.text().catch(() => "")
  if (outcome.answer.ok && /"type"\s*:\s*"response\.completed"/.test(text))
    return gateway.health.note(source, { ms: Math.round(performance.now() - started) })
  console.error(`[gateway] check of ${nameOf(source)} failed: ${outcome.answer.status} ${errorCode(parseObject(text)) ?? ""}`)
  return gateway.health.note(source, outcome.answer.ok ? refusals.unreachable() : refusals.unknownModel())
}
