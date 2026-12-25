import type { Account } from "./config"
import { object, type Json } from "./json"

const TIME_ZONE = "Europe/Warsaw"
const DAY = 24 * 60 * 60 * 1000

/**
 * Why a source didn't answer. `limit` and `credit` pass with time or money, `account` needs the admin, `refused` means
 * that this account can't use the model. Without a reason the request itself is wrong, and nobody else would take it.
 */
export type Reason = "limit" | "credit" | "account" | "refused" | "unreachable"

/**
 * An answer the person using OpenCode reads as it is, so it's short, plain Polish. The shape is OpenAI's.
 *
 * OpenCode retries a failed request up to ten times unless the answer says `x-should-retry: false`, and replaces the
 * message with its own English one when the body holds a provider's limit code. So these bodies never quote upstream.
 */
export class Refusal extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    readonly code: string,
    message: string,
    readonly retry = false,
    /** When a used-up limit renews. An app reads it from the body, to say it in its own words. */
    readonly resetsAt?: Date,
    readonly reason?: Reason,
  ) {
    super(message)
  }

  response() {
    const resets_at = this.resetsAt && Math.floor(this.resetsAt.getTime() / 1000)
    return Response.json(
      { error: { message: this.message, type: this.type, param: null, code: this.code, resets_at } },
      { status: this.status, headers: this.retry ? {} : { "x-should-retry": "false" } },
    )
  }

  /**
   * The same answer as an event of a stream that already started. The code stays out of the event's own error, because
   * OpenCode would show it in front of the message. Without a status or headers, the type tells it whether to retry.
   */
  event(original: Json): Json {
    const { sequence_number } = original
    const error = { type: this.type, message: this.message }
    if (original.type !== "response.failed") return { type: "error", sequence_number, error }
    const { id } = object(original.response)
    const response = { id, object: "response", status: "failed", error: { code: this.code, message: this.message } }
    return { type: "response.failed", sequence_number, error, response }
  }
}

const invalid = (status: number, code: string, message: string, reason?: Reason) =>
  new Refusal(status, "invalid_request_error", code, message, false, undefined, reason)
const limit = (message: string, resetsAt?: Date, reason: Reason = "limit") =>
  new Refusal(429, "insufficient_quota", "insufficient_quota", message, false, resetsAt, reason)
const account = (message: string) => invalid(503, "account_not_ready", message, "account")
const away = (status: number, code: string, message: string) =>
  new Refusal(status, "server_error", code, message, true, undefined, "unreachable")

export const refusals = {
  unknownKey: () =>
    new Refusal(
      401,
      "authentication_error",
      "invalid_api_key",
      "Ten klucz dostępu nie działa. Poproś administratora o nowy.",
    ),
  unknownModel: () => invalid(404, "model_not_found", "Ten model nie jest dostępny. Wybierz inny z listy.", "refused"),
  unknownEndpoint: () => invalid(404, "unknown_endpoint", "Bramka modeli nie obsługuje tego adresu."),
  invalidBody: () => invalid(400, "invalid_body", "Bramka modeli nie rozumie tego zapytania."),
  tooLarge: () => invalid(413, "request_too_large", "Ta wiadomość jest za duża. Usuń część załączników."),
  noConfig: () =>
    new Refusal(503, "server_error", "not_configured", "Bramka modeli nie jest jeszcze gotowa. Spróbuj za chwilę.", true),
  unreachable: () => away(502, "upstream_unreachable", "Modele chwilowo nie odpowiadają. Spróbuj za chwilę."),
  notConnected: (name = "ChatGPT") => account(`Konto ${name} nie jest połączone. Daj znać administratorowi.`),
  connectionExpired: (name = "ChatGPT") => account(`Połączenie z kontem ${name} wygasło. Daj znać administratorowi.`),
  noKey: () => account("Nie masz jeszcze klucza do tego modelu. Daj znać administratorowi."),
  freeLimit: () => limit("Wykorzystano limit darmowych modeli. Spróbuj ponownie później."),
  keyRejected: () => account("Twój klucz do tego modelu przestał działać. Daj znać administratorowi."),
}

const dayIn = new Intl.DateTimeFormat("pl-PL", { timeZone: TIME_ZONE, day: "numeric", month: "long" })
const timeIn = new Intl.DateTimeFormat("pl-PL", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit" })

/** " Odnowi się dziś o 18:40.", with the day by name only when it is today or tomorrow. */
function renewal(at: Date | undefined, now: Date) {
  if (!at) return " Spróbuj ponownie później."
  const day = dayIn.format(at)
  const tomorrow = dayIn.format(new Date(now.getTime() + DAY))
  const when = day === dayIn.format(now) ? "dziś" : day === tomorrow ? "jutro" : day
  return ` Odnowi się ${when} o ${timeIn.format(at)}.`
}

/** The error object of a failed response or of a stream's error event, wherever this provider puts it. */
function errorOf(body: Json) {
  const places = [body.error, object(body.response).error, body.detail].map(object)
  return places.find(error => Object.keys(error).length > 0) ?? body
}

function codesOf(body: Json) {
  const error = errorOf(body)
  return [error.code, error.type, body.code].filter((code): code is string => typeof code === "string")
}

/** The provider's own error code, for the log. Anything that doesn't look like a code stays out of it. */
export function errorCode(body: Json) {
  return codesOf(body).find(code => /^[\w.-]{1,80}$/.test(code))
}

function resetOf(body: Json, headers: Headers | undefined, now: Date) {
  const error = errorOf(body)
  const candidates = [
    typeof error.resets_at === "number" ? error.resets_at * 1000 : undefined,
    typeof error.resets_in_seconds === "number" ? now.getTime() + error.resets_in_seconds * 1000 : undefined,
    Date.parse(String(object(body.metadata).resetsAt ?? object(error.metadata).resetsAt)),
    now.getTime() + Number(headers?.get("retry-after") ?? NaN) * 1000,
  ]
  // No limit runs longer than a month or so; a time further away is in a unit this doesn't know.
  const latest = now.getTime() + 60 * DAY
  const at = candidates.find(time => time !== undefined && time > now.getTime() && time < latest)
  return at === undefined ? undefined : new Date(at)
}

const CHATGPT_LIMIT = new Set([
  "usage_limit_reached",
  "usage_limit_exceeded",
  "subscription_sharing_usage_limit_exceeded",
  "subscription_sharing_workplace_individual_usage_limit_exceeded",
])
const CHATGPT_SIGN_IN = new Set([
  "subscription_sharing_user_not_eligible",
  "subscription_sharing_invalid_user",
  "chatpass_v2_scope_not_authorized",
  "chatpass_v2_invalid_authorization_context",
])
const CHATGPT_BUSY = new Set(["subscription_sharing_usage_unavailable", "subscription_sharing_user_unavailable"])
const KEY_LIMIT = new Set(["provider_limit_reached", "GoUsageLimitError", "FreeUsageLimitError", "FreeLimitGoActiveError"])
const KEY_CREDIT = new Set(["CreditLimitExceeded", "CreditsError", "insufficient_quota", "billing_error"])

/** Whose error codes to expect, and what to call the account. */
export type Voice = "chatgpt" | "opencode" | "key"

export const voiceOf = (account: Account): Voice =>
  account.type !== "connection" ? "key" : account.integration === "openai" ? "chatgpt" : "opencode"

/**
 * What to tell the person when an account itself refused: a used-up limit, a missing right or a dead sign-in. Any other
 * failure gives undefined.
 *
 * A stream's error event has no status; its codes alone decide.
 */
export function refusalFor(
  voice: Voice,
  failure: { readonly status?: number; readonly body: Json; readonly headers?: Headers },
  now = new Date(),
): Refusal | undefined {
  const { body } = failure
  const codes = codesOf(body)
  const has = (known: ReadonlySet<string>) => codes.some(code => known.has(code))
  const resetsAt = resetOf(body, failure.headers, now)
  const renews = renewal(resetsAt, now)

  if (voice === "chatgpt") {
    if (has(CHATGPT_LIMIT)) return limit(`Wykorzystano limit konta ChatGPT.${renews}`, resetsAt)
    if (codes.includes("usage_not_included"))
      return limit("Abonament ChatGPT nie obejmuje tego modelu. Wybierz inny.", undefined, "refused")
    if (failure.status === 404 || (failure.status === 400 && /model.*not supported/i.test(String(body.detail))))
      return invalid(404, "model_not_found", "Konto ChatGPT nie ma tego modelu. Wybierz inny.", "refused")
    if (failure.status === 401 || has(CHATGPT_SIGN_IN)) return refusals.connectionExpired()
    if (has(CHATGPT_BUSY))
      return away(503, "account_busy", "Konto ChatGPT jest chwilowo niedostępne. Spróbuj za chwilę.")
    if (failure.status === 403 || codes.some(code => /^(subscription_sharing|chatpass_v2)_/.test(code)))
      return invalid(400, "account_refused", "Konto ChatGPT nie przyjęło tego zapytania. Wybierz inny model.", "refused")
    return undefined
  }

  if (codes.includes("BudgetLimitError"))
    return limit(
      object(body.metadata).coverage === "models"
        ? `Wykorzystano limit wydatków na ten model.${renews} Możesz wybrać inny.`
        : `Wykorzystano limit wydatków na modele.${renews}`,
      resetsAt,
      "credit",
    )
  if (has(KEY_LIMIT)) return limit(`Wykorzystano limit na modele.${renews}`, resetsAt)
  if (failure.status === 402 || has(KEY_CREDIT))
    return limit("Skończyły się środki na modele. Daj znać administratorowi.", undefined, "credit")
  if (failure.status === 401) return voice === "opencode" ? refusals.connectionExpired("OpenCode") : refusals.keyRejected()
  if (failure.status === 403 || failure.status === 404) return refusals.unknownModel()
  return undefined
}
