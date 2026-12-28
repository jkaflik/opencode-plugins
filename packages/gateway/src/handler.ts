import { askSource, mayMoveOn, tellingOf, type Gateway as Asking, type Outcome } from "./ask"
import { findClient, OWNER, type Account, type Client, type Config, type ConfigFile } from "./config"
import { withConnected } from "./connected"
import { attachments, sealOf } from "./fit"
import { object, type Json } from "./json"
import {
  allowedSources,
  exposedAccount,
  exposedModels,
  homeOf,
  isReady,
  listAccountModels,
  listModels,
  type Catalog,
  type OpenCatalog,
} from "./models"
import { errorCode, Refusal, refusalFor, refusals, voiceOf } from "./refusal"
import { readUsage, relay } from "./relay"
import { nameOf, Unreadable, type Model, type Settings, type SettingsFile, type Source } from "./settings"
import type { Endpoint, Payload } from "./upstream"

export const MAX_BODY = 40 * 1024 * 1024

const ENDPOINTS: Readonly<Record<string, Endpoint | undefined>> = {
  "/v1/responses": "responses",
  "/v1/chat/completions": "chat/completions",
  "/v1/images/generations": "images/generations",
  "/v1/images/edits": "images/edits",
}

/** `/v1/accounts/<account>/<rest>` works like `/v1/<rest>`, with the account's own models. The name can't hold a path. */
const ACCOUNT_PATH = /^\/v1\/accounts\/([a-z0-9][a-z0-9_-]*)(\/.+)$/i

function route(pathname: string) {
  const [, account, rest] = ACCOUNT_PATH.exec(pathname) ?? []
  return account ? { account, path: `/v1${rest}` } : { account: undefined, path: pathname }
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

export interface Gateway extends Asking {
  readonly config: ConfigFile
  readonly settings: SettingsFile
  readonly openCatalog: OpenCatalog
}

/**
 * The settings, the catalog, and the config with the accounts that come from them. When nobody can read the saved
 * settings, only the owner gets in.
 */
export async function openHome(gateway: Gateway, listed: Config, client: Client) {
  const read = client.name === OWNER ? gateway.settings.readAsOwner(listed) : gateway.settings.read(listed)
  const saved = read.catch(error => {
    throw error instanceof Unreadable ? refusals.noConfig() : error
  })
  const [settings, catalog] = await Promise.all([saved, gateway.openCatalog()])
  return { config: withConnected(listed, settings, catalog), settings, catalog }
}

interface Home {
  readonly config: Config
  readonly settings: Settings
  readonly catalog: Catalog
}

/** Whom to ask, in order, and how. */
interface Plan extends Pick<Model, "effort" | "pastLimit"> {
  readonly sources: readonly Source[]
}

export function createHandler(gateway: Gateway) {
  /** `accountName` is there when the client asks an exposed account for one of its own models. */
  async function forward(
    request: Request,
    endpoint: Endpoint,
    listed: Config,
    client: Client,
    log: LogLine,
    accountName: string | undefined,
  ) {
    const payload = await readPayload(request).catch(error => {
      throw error instanceof Refusal ? error : refusals.invalidBody()
    })
    const name = payload instanceof FormData ? payload.get("model") : payload.model
    const home = await openHome(gateway, listed, client)
    log.set({ model: JSON.stringify(String(name).slice(0, 80)) })
    const plan =
      accountName === undefined
        ? planNamed(home, client, endpoint, payload, name, log)
        : planExposed(home, client, endpoint, accountName, name, log)
    return ask(request, { ...home, client, endpoint, payload }, plan, log)
  }

  /** One model of an exposed account. Nothing stands in for it, because the client chose exactly this one. */
  function planExposed(home: Home, client: Client, endpoint: Endpoint, accountName: string, name: unknown, log: LogLine): Plan {
    const { config, settings, catalog } = home
    const account = exposedAccount(config, accountName, client, settings)
    const info = account && exposedModels(account, catalog).find(({ id }) => id === name)
    if (!info || (info.type === "image") !== endpoint.startsWith("images/")) throw refusals.unknownModel()
    if (voiceOf(account) === "chatgpt" && endpoint === "chat/completions") throw refusals.unknownModel()
    const source = { account: accountName, model: info.id }
    log.set({ model: nameOf(source) })
    return { sources: [source], pastLimit: false }
  }

  /** A model from the settings, with the sources this client may use. */
  function planNamed(home: Home, client: Client, endpoint: Endpoint, payload: Payload, name: unknown, log: LogLine): Plan {
    const { config, settings, catalog } = home
    const model = settings.models.find(({ id }) => id === name)
    if (model) log.set({ model: model.id })
    // Only names from the settings count. A provider's own model ID or an "account/model" gets the same answer as a typo.
    if (!model || (model.type === "image") !== endpoint.startsWith("images/")) throw refusals.unknownModel()
    const allowed = allowedSources(config, model, client, settings).filter(source => {
      const account = config.accounts.get(source.account)!
      // ChatGPT sign-ins only speak the Responses API, and others are translated only from it.
      const speaksChat = voiceOf(account) !== "chatgpt" && account.type !== "provider"
      return account.type !== "direct" && (speaksChat || endpoint !== "chat/completions")
    })
    if (allowed.length === 0) throw refusals.unknownModel()

    const attached = payload instanceof FormData || model.type === "image" ? new Set<string>() : attachments(payload)
    const able = allowed.filter(source => {
      const info = catalog.find(config.accounts.get(source.account)!, source.model)
      return !info || Array.from(attached).every(kind => info.capabilities.input.includes(kind))
    })
    // When nobody reads it, the provider explains it better.
    return { sources: able.length > 0 ? able : allowed, effort: model.effort, pastLimit: model.pastLimit }
  }

  async function ask(
    request: Request,
    asked: Pick<Home, "config" | "catalog"> & { readonly client: Client; readonly endpoint: Endpoint; readonly payload: Payload },
    { sources, effort, pastLimit }: Plan,
    log: LogLine,
  ) {
    const { config, client, catalog, endpoint, payload } = asked
    const failures: Extract<Outcome, { refusal: Refusal }>[] = []
    for (const source of sources) {
      const last = source === sources.at(-1)
      log.set({ source: nameOf(source), upstream: undefined, code: undefined })
      const outcome = await askSource(
        gateway,
        source,
        { config, client, catalog, endpoint, payload, headers: request.headers, effort, signal: request.signal },
        !last && endpoint === "responses",
      )
      if (!("refusal" in outcome)) return passOn(outcome.answer, source, config.accounts.get(source.account)!, request.signal, log)
      failures.push(outcome)
      log.set({ failed: failures.map((failure, index) => `${sources[index].account}:${failure.note}`).join(","), code: outcome.code })
      if (!mayMoveOn(outcome.refusal, pastLimit)) break
    }
    const { refusal, answer } = tellingOf(failures)
    // The provider's own words, when they aren't about an account.
    if (answer && refusal.reason === "unreachable" && !answer.ok) return passOn(answer, sources[0], undefined, request.signal, log)
    throw refusal
  }

  function passOn(response: Response, source: Source, account: Account | undefined, signal: AbortSignal, log: LogLine) {
    const headers = answerHeaders(response.headers)
    if (!response.body || !account || !response.ok) {
      log.set({ upstream: response.status })
      return log.answer(new Response(response.body, { status: response.status, headers }))
    }
    const rewrite = (event: Json) => {
      const refusal = refusalFor(voiceOf(account), { body: event })
      if (!refusal) return undefined
      gateway.health.note(source, refusal)
      log.set({ code: errorCode(event), refused: refusal.code })
      return refusal.event(event)
    }
    const body = relay(response.body, {
      rewrite: response.headers.get("content-type")?.includes("text/event-stream") ? rewrite : undefined,
      mark: sealOf(source),
      end(ending, tail) {
        // Whoever leaves first breaks the other side as well, so the signal tells who it was.
        if (ending !== "done") log.set({ closed: signal.aborted ? "client" : ending })
        log.set(readUsage(tail))
        log.write(response.status)
      },
    })
    return new Response(body, { status: response.status, headers })
  }

  return async (request: Request, server?: Pick<Bun.Server<unknown>, "timeout">) => {
    const { pathname } = new URL(request.url)
    const listed = await gateway.config.read()
    if (pathname === "/healthz") return new Response(listed ? "ok" : "no valid config", { status: listed ? 200 : 503 })

    const log = new LogLine()
    try {
      if (!listed) throw refusals.noConfig()
      const client = await findClient(listed, gateway.keys, request.headers.get("authorization"))
      if (!client) throw refusals.unknownKey()
      log.set({ client: client.name })
      const { account, path } = route(pathname)
      if (request.method === "GET" && account !== undefined && path === "/v1/models") {
        log.set({ endpoint: "models", account })
        const { config, settings, catalog } = await openHome(gateway, listed, client)
        const models = listAccountModels(config, account, client, catalog, settings)
        if (!models) throw refusals.unknownModel()
        return log.answer(Response.json(models))
      }
      if (request.method === "GET" && (pathname === "/v1/models" || pathname === "/v1/home")) {
        const { config, settings, catalog } = await openHome(gateway, listed, client)
        if (pathname === "/v1/models") {
          log.set({ endpoint: "models" })
          return log.answer(Response.json(listModels(config, settings, client, catalog)))
        }
        // Every instance asks for it a few times a minute, so it stays out of the log.
        const ready = (name: string) => isReady(gateway, name, config.accounts.get(name)!, client.name)
        return Response.json(await homeOf(config, settings, client, catalog, ready))
      }
      const endpoint = request.method === "POST" ? ENDPOINTS[path] : undefined
      if (!endpoint) throw refusals.unknownEndpoint()
      log.set({ endpoint })
      // A model may think for minutes before its first word.
      server?.timeout(request, 0)
      return await forward(request, endpoint, listed, client, log, account)
    } catch (error) {
      if (request.signal.aborted) {
        log.set({ closed: "client" })
        return log.answer(new Response(null, { status: 499 }))
      }
      if (!(error instanceof Refusal)) console.error(`[gateway] ${error instanceof Error ? error.message : error}`)
      const refusal = error instanceof Refusal ? error : refusals.unreachable()
      log.set({ refused: refusal.code })
      return log.answer(refusal.response())
    }
  }
}
