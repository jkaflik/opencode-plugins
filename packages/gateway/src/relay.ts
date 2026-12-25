import { seal } from "./fit"
import { parseObject, type Json } from "./json"

const TAIL = 16 * 1024
const NEWLINE = 0x0a
const RETURN = 0x0d

export type Ending = "done" | "client" | "upstream"
type Rewrite = (event: Json) => Json | undefined

/** Token counts from the end of an answer: OpenAI's APIs put `usage` in the last event, or last in a JSON body. */
export function readUsage(tail: string) {
  const start = Array.from(tail.matchAll(/"usage"\s*:\s*\{/g)).at(-1)?.index
  if (start === undefined) return {}
  const usage = tail.slice(start)
  const number = (name: string) => {
    const value = new RegExp(`"${name}"\\s*:\\s*([\\d.eE+-]+)`).exec(usage)?.[1]
    return value === undefined ? undefined : Number(value)
  }
  return {
    input: number("(?:input|prompt)_tokens"),
    cached: number("cached_tokens"),
    output: number("(?:output|completion)_tokens"),
    cost: number("cost"),
  }
}

/** The index after the last blank line in `chunk`, which ends an event, or 0. `before` is what came right ahead of it. */
function lastEventEnd(before: Uint8Array, chunk: Uint8Array) {
  const at = (index: number) => (index >= 0 ? chunk[index] : before[before.length + index])
  for (let end = chunk.length; end > 0; end--) {
    if (at(end - 1) !== NEWLINE) continue
    if (at(end - 2) === NEWLINE || (at(end - 2) === RETURN && at(end - 3) === NEWLINE)) return end
  }
  return 0
}

/** An answer that failed before it said anything, and the same answer to pass on when it didn't. */
export interface Opening {
  readonly failure?: Json
  readonly body: ReadableStream<Uint8Array>
}

const EVENT = /^data: ?(\{.*)$/gm
const FAILED = new Set(["error", "response.failed"])
// These only say that the request has arrived.
const PREAMBLE = new Set(["response.created", "response.queued", "response.in_progress", "response.metadata"])

/**
 * Waits for the first event that says something. Some providers take a request and refuse it a moment later, inside
 * the stream, when another source could still answer. After `patience` it stops waiting: the model is thinking.
 */
export async function openingOf(body: ReadableStream<Uint8Array>, patience = 3000): Promise<Opening> {
  const reader = body.getReader()
  const seen: Uint8Array[] = []
  const late = new Promise<undefined>(resolve => setTimeout(resolve, patience, undefined))
  let next = reader.read()
  let failure: Json | undefined
  while (true) {
    const piece = await Promise.race([next, late]).catch(() => undefined)
    if (!piece || piece.done) break
    seen.push(piece.value)
    next = reader.read()
    // A failed read is reported to whoever reads the body below.
    next.catch(() => {})
    const events = Array.from(Buffer.concat(seen).toString("utf8").matchAll(EVENT), match => parseObject(match[1]))
    const telling = events.find(({ type }) => {
      const name = String(type)
      return FAILED.has(name) || (name.startsWith("response.") && !PREAMBLE.has(name))
    })
    if (!telling) continue
    if (FAILED.has(String(telling.type))) failure = telling
    break
  }
  return {
    failure,
    body: new ReadableStream<Uint8Array>({
      async pull(controller) {
        const kept = seen.shift()
        if (kept) return controller.enqueue(kept)
        const { done, value } = await next
        if (done) return controller.close()
        next = reader.read()
        next.catch(() => {})
        controller.enqueue(value)
      },
      cancel: reason => reader.cancel(reason),
    }),
  }
}

const ERROR_EVENT = /"type"\s*:\s*"(?:error|response\.failed)"|"error"\s*:\s*\{/

function rewriteErrors(bytes: Buffer, rewrite: Rewrite) {
  if (!ERROR_EVENT.test(bytes.toString("latin1"))) return bytes
  // Splitting after each blank line keeps every event's own bytes, line endings included.
  const events = bytes.toString("utf8").split(/(?<=\n\r?\n)/)
  let changed = false
  const next = events.map(event => {
    if (!ERROR_EVENT.test(event)) return event
    const data = Array.from(event.matchAll(/^data: ?(.*?)\r?$/gm), match => match[1]).join("\n")
    const replaced = rewrite(parseObject(data))
    if (!replaced) return event
    changed = true
    return `${/^event:/m.test(event) ? `event: ${replaced.type}\n` : ""}data: ${JSON.stringify(replaced)}\n\n`
  })
  return changed ? Buffer.from(next.join("")) : bytes
}

/**
 * Passes an answer on byte for byte. With `rewrite`, the answer is an event stream: each event goes on once it is
 * whole, `rewrite` may replace the error events, and `mark` goes in front of encrypted thoughts. Nothing else changes.
 */
export function relay(
  body: ReadableStream<Uint8Array>,
  options: { readonly rewrite?: Rewrite; readonly mark: string; readonly end: (ending: Ending, tail: string) => void },
) {
  const { rewrite, mark } = options
  const reader = body.getReader()
  // The start of an event whose end hasn't arrived, and its last two bytes, where the blank line may begin.
  let held: Uint8Array[] = []
  let edge = Buffer.alloc(0)
  let tail = Buffer.alloc(0)
  let ended = false

  const end = (ending: Ending) => {
    if (ended) return
    ended = true
    options.end(ending, tail.toString("latin1"))
  }

  const wholeEvents = (chunk: Uint8Array) => {
    const split = lastEventEnd(edge, chunk)
    const whole = split > 0 ? Buffer.concat([...held, chunk.subarray(0, split)]) : undefined
    if (whole) {
      held = []
      edge = Buffer.alloc(0)
    }
    const rest = chunk.subarray(split)
    if (rest.length > 0) held.push(rest)
    edge = Buffer.concat([edge, rest.subarray(-2)]).subarray(-2)
    return whole
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const send = (bytes: Uint8Array) => {
        tail = Buffer.concat([tail, bytes.subarray(-TAIL)]).subarray(-TAIL)
        controller.enqueue(bytes)
      }
      try {
        while (true) {
          const { done, value } = await reader.read()
          if (done) {
            if (rewrite && held.length > 0) send(seal(rewriteErrors(Buffer.concat(held), rewrite), mark))
            controller.close()
            return end("done")
          }
          if (!rewrite) return send(value)
          const whole = wholeEvents(value)
          if (whole) return send(seal(rewriteErrors(whole, rewrite), mark))
        }
      } catch (error) {
        end("upstream")
        controller.error(error)
      }
    },
    cancel(reason) {
      end("client")
      return reader.cancel(reason)
    },
  })
}
