import { AIError, type ImageModel, type LanguageModel } from "@opencode/ai"
import type { Plugin } from "@opencode/plugin"
import { randomUUID } from "node:crypto"
import type { Account } from "./config"
import { client, modelOf } from "./connected"
import { object, type Json } from "./json"
import type { Catalog, Info } from "./models"
import { toEvents, toRequest } from "./responses"
import { shapeOf } from "./shape"
import { sessionOf, type Payload } from "./upstream"

// Asks a provider in its own words and answers like OpenAI's API, so the rest of the gateway can't tell the difference.

const MONEY = /credit|balance|billing|payment|insufficient/i

/** A failure as OpenAI's API would report it. */
function failureOf(error: unknown): { status: number; error: Json } {
  if (!(error instanceof AIError)) return { status: 502, error: { code: "internal_error", message: "Internal error" } }
  const { reason, status, code, message } = error
  const as = (status: number, code: string) => ({ status, error: { code, message } })
  // Anthropic reports it like a mistake in the request.
  if (status === 402 || /credit balance/i.test(message)) return as(402, "insufficient_quota")
  switch (reason._tag) {
    case "RateLimit":
      // Google and OpenRouter say with it also that the free requests of a day are gone.
      return as(429, /per-?day/i.test(reason.body ?? "") ? "provider_limit_reached" : "rate_limit_exceeded")
    case "QuotaExceeded":
      return MONEY.test(`${code} ${message}`) ? as(402, "insufficient_quota") : as(429, "provider_limit_reached")
    case "Authentication":
      return as(status === 403 ? 403 : 401, "invalid_api_key")
    case "ProviderConfiguration":
      return as(401, "invalid_api_key")
    case "ContextOverflow":
      return as(400, "context_length_exceeded")
    case "PayloadTooLarge":
      return as(413, "request_too_large")
    case "InvalidRequest":
      return status === 404 || code === "model_not_found" ? as(404, "model_not_found") : as(400, code ?? "invalid_request")
    case "InvalidReasoning":
      return as(400, "invalid_encrypted_content")
    case "MediaLimit":
    case "ContentFilter":
    case "Unsupported":
      return as(400, code ?? "invalid_request")
    default:
      return as(502, "server_error")
  }
}

const refuse = (failure: unknown) => {
  const { status, error } = failureOf(failure)
  const wait = failure instanceof AIError && failure.retryAfterMs
  return Response.json({ error }, { status, headers: wait ? { "retry-after": String(Math.ceil(wait / 1000)) } : {} })
}

async function askForText(model: LanguageModel, payload: Json, affinity: string | undefined, signal: AbortSignal) {
  const left = new AbortController()
  const taken = Promise.withResolvers<void>()
  const answer = client.stream(toRequest(payload, model, affinity), {
    signal: AbortSignal.any([signal, left.signal]),
    async middleware(request, next) {
      const response = await next(request)
      if (response.ok) taken.resolve()
      return response
    },
  })
  const iterator = answer[Symbol.asyncIterator]()
  const first = iterator.next()
  try {
    await Promise.race([taken.promise, first])
  } catch (error) {
    signal.throwIfAborted()
    return refuse(error)
  }

  const id = `resp_${randomUUID()}`
  const events = toEvents({ [Symbol.asyncIterator]: () => resumed(first, iterator) }, id, String(payload.model))
  if (payload.stream !== true) {
    try {
      let last: Json = {}
      for await (const event of events) last = event
      return Response.json(last.response)
    } catch (error) {
      signal.throwIfAborted()
      return refuse(error)
    }
  }

  const encoder = new TextEncoder()
  let sequence_number = 0
  const write = (event: Json) =>
    encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number: sequence_number++ })}\n\n`)
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await events.next()
        if (done) controller.close()
        else controller.enqueue(write(value))
      } catch (error) {
        if (signal.aborted || left.signal.aborted) return controller.error(error)
        const response = { id, object: "response", status: "failed", error: failureOf(error).error }
        controller.enqueue(write({ type: "response.failed", response }))
        controller.close()
      }
    },
    cancel: () => left.abort(),
  })
  return new Response(body, { headers: { "content-type": "text/event-stream" } })
}

/** The rest of an iterator whose first step somebody has already asked for. */
function resumed<T>(first: Promise<IteratorResult<T>>, rest: AsyncIterator<T>): AsyncIterator<T> {
  let step: Promise<IteratorResult<T>> | undefined = first
  return {
    next() {
      const next = step ?? rest.next()
      step = undefined
      return next
    },
  }
}

/** Asks for pictures, drawn from nothing or from the ones in the form. */
async function askForImages(model: ImageModel, payload: Json | FormData, signal: AbortSignal) {
  const isForm = payload instanceof FormData
  const fields = isForm ? object(Object.fromEntries(payload)) : payload
  const files = isForm ? Array.from(payload).flatMap(([name, value]) => (name !== "mask" && value instanceof File ? value : [])) : []
  const shape = shapeOf(fields.size)
  try {
    const { images, usage } = await client.image.generate(
      {
        model,
        prompt: String(fields.prompt),
        images: await Promise.all(files.map(file => file.arrayBuffer())),
        n: Number(fields.n) || undefined,
        aspect: shape && `${shape[0]}:${shape[1]}`,
      },
      { signal },
    )
    const data = await Promise.all(images.map(async image => ({ b64_json: await client.base64(image, { signal }) })))
    return Response.json({ data, usage: usage && { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens } })
  } catch (error) {
    signal.throwIfAborted()
    return refuse(error)
  }
}

/** Asks a model of a connected provider. Resolves when the provider has taken the request or refused it, like `fetch`. */
export async function askProvider(
  ctx: Pick<Plugin.Context, "integration">,
  catalog: Catalog,
  account: Account,
  info: Info,
  payload: Payload,
  headers: Headers,
  signal: AbortSignal,
  clientName?: string,
) {
  const effort = payload instanceof FormData ? undefined : object(payload.reasoning).effort
  const model = await modelOf(ctx, catalog, account, info, effort)
  if (model.kind === "image") return askForImages(model, payload, signal)
  const body = object(payload)
  const rawCacheKey = typeof body.prompt_cache_key === "string" ? body.prompt_cache_key : ""
  const thread = sessionOf(headers).thread ?? (/^[\w.:-]{1,128}$/.test(rawCacheKey) ? rawCacheKey : undefined)
  const kind = headers.get("x-opencode-request-kind")?.toLowerCase()
  if (kind && kind !== "primary")
    return askForText(model, { ...body, tools: [], tool_choice: "none" }, undefined, signal)
  const affinity = thread && clientName ? `gw:${clientName}:${thread}` : undefined
  return askForText(model, body, affinity, signal)
}
