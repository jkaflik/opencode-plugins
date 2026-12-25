import type { LanguageModel, LLMRequestInput, ReasoningPart, StreamEvent, TextPart, ToolCallPart } from "@opencode/ai"
import { randomUUID } from "node:crypto"
import { object, parseObject, type Json } from "./json"

// Between the Responses API, which clients speak, and the neutral form of `@opencode/ai`, which it turns into the
// words of each provider.

type Request = LLMRequestInput<LanguageModel>
type Message = NonNullable<Request["messages"]>[number]
type Said = TextPart | ReasoningPart | ToolCallPart
/** What a provider wants to see again next time, such as the signature of a thought. */
type Native = NonNullable<TextPart["native"]>

const list = (value: unknown) => (Array.isArray(value) ? value.map(object) : [])
const text = (value: unknown) => (typeof value === "string" ? value : "")

/**
 * The Responses API has a place for a provider's own data only in thoughts. So that of a text or a tool call goes into
 * an empty thought right behind it, with `of` to say what it belongs to.
 */
const pack = (native: Native | undefined, of?: string) => Buffer.from(JSON.stringify({ native, of })).toString("base64")
const unpack = (packed: unknown) =>
  parseObject(Buffer.from(text(packed), "base64").toString("utf8")) as { native?: Native; of?: string }
const OF_TEXT = "text"

/** The parts of a message, or of what a tool found. */
function partsOf(content: unknown) {
  if (typeof content === "string") return content ? [{ type: "text" as const, text: content }] : []
  return list(content).flatMap(part => {
    const url = text(part.image_url) || text(part.file_data) || text(part.file_url)
    if (url) return { type: "media" as const, url, filename: text(part.filename) || undefined }
    const words = text(part.text) || text(part.refusal)
    return words ? { type: "text" as const, text: words } : []
  })
}

const typeIn = (url: string) => /^data:([^;,]+)/.exec(url)?.[1]

function toolResult(output: unknown) {
  if (typeof output === "string") return { type: "text" as const, value: output }
  const value = partsOf(output).map(part =>
    part.type === "text"
      ? part
      : { type: "file" as const, uri: part.url, mime: typeIn(part.url) ?? "image/png", name: part.filename },
  )
  return { type: "content" as const, value }
}

function toolChoice(choice: unknown, parallel: unknown): Request["toolChoice"] {
  const one = parallel === false ? { disableParallelToolUse: true } : {}
  const { type, name } = object(choice)
  if (type === "function") return { type: "tool", name: text(name), ...one }
  if (choice === "none" || choice === "required") return { type: choice, ...one }
  return parallel === false ? { type: "auto", ...one } : undefined
}

function messagesOf(input: unknown) {
  if (typeof input === "string") return { system: [], messages: [{ role: "user" as const, content: input }] }
  const system: { type: "text"; text: string }[] = []
  const messages: Message[] = []
  const names = new Map<string, string>()
  /** The assistant's answer that is still going on, or a new one. */
  let answer: Said[] = []
  const say = (part: Said) => {
    if (messages.at(-1)?.role !== "assistant") messages.push({ role: "assistant", content: (answer = []) })
    answer.push(part)
  }
  for (const item of list(input)) {
    if (item.type === "reasoning") {
      const { native, of } = unpack(item.encrypted_content)
      if (!of) {
        say({ type: "reasoning", text: list(item.summary).map(part => text(part.text)).join("\n\n"), native })
        continue
      }
      const owner = answer.findLastIndex(part => (part.type === "tool-call" ? part.id : part.type) === of)
      if (owner >= 0) answer[owner] = { ...answer[owner], native }
    } else if (item.type === "function_call") {
      const [id, name] = [text(item.call_id), text(item.name)]
      names.set(id, name)
      say({ type: "tool-call", id, name, input: parseObject(text(item.arguments)) })
    } else if (item.type === "function_call_output") {
      const id = text(item.call_id)
      const result = { type: "tool-result" as const, id, name: names.get(id) ?? "", result: toolResult(item.output) }
      const last = messages.at(-1)
      if (last?.role === "tool") (last.content as object[]).push(result)
      else messages.push({ role: "tool", content: [result] })
    } else if (item.role === "assistant") {
      for (const part of partsOf(item.content)) if (part.type === "text") say(part)
    } else if (item.role === "user") {
      const content = partsOf(item.content).map(part =>
        part.type === "text" ? part : { type: "media" as const, media: part.url, filename: part.filename },
      )
      messages.push({ role: "user", content })
    } else if (item.role === "system" || item.role === "developer") {
      const parts = partsOf(item.content).filter(part => part.type === "text")
      if (messages.length === 0) system.push(...parts)
      else messages.push({ role: "system", content: parts })
    }
  }
  return { system, messages }
}

const number = (value: unknown) => (typeof value === "number" ? value : undefined)

/** A Responses request in the form that fits any provider. */
export function toRequest(payload: Json, model: LanguageModel, affinity: string | undefined): Request {
  const { system, messages } = messagesOf(payload.input)
  const instructions = text(payload.instructions)
  return {
    model,
    system: [...(instructions ? [{ type: "text" as const, text: instructions }] : []), ...system],
    messages,
    tools: list(payload.tools)
      .filter(tool => tool.type === "function")
      .map(tool => ({ name: text(tool.name), description: text(tool.description), inputSchema: object(tool.parameters) })),
    toolChoice: toolChoice(payload.tool_choice, payload.parallel_tool_calls),
    maxTokens: number(payload.max_output_tokens),
    temperature: number(payload.temperature),
    topP: number(payload.top_p),
    affinity,
  }
}

type Usage = Extract<StreamEvent, { type: "finish" }>["usage"]

const usageOf = (usage: Usage) =>
  usage && {
    input_tokens: usage.inputTokens ?? 0,
    input_tokens_details: {
      cached_tokens: usage.cacheReadInputTokens ?? 0,
      cache_write_tokens: usage.cacheWriteInputTokens,
    },
    output_tokens: usage.outputTokens ?? 0,
    output_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
    total_tokens: usage.totalTokens ?? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0),
    cost: usage.cost?.usd,
  }

const INCOMPLETE: Record<string, string | undefined> = { length: "max_output_tokens", "content-filter": "content_filter" }

/** What the model says aloud and what it thinks go out alike, only under other names. */
const WORDS = {
  text: {
    item: { type: "message", role: "assistant", content: [] },
    part: (text: string) => ({ type: "output_text", text, annotations: [] }),
    place: { content_index: 0 },
    partEvent: "response.content_part",
    textEvent: "response.output_text",
  },
  thought: {
    item: { type: "reasoning", summary: [] },
    part: (text: string) => ({ type: "summary_text", text }),
    place: { summary_index: 0 },
    partEvent: "response.reasoning_summary_part",
    textEvent: "response.reasoning_summary_text",
  },
}

interface Slot {
  readonly item: Json
  /** Where the item is, as every event about it says. */
  readonly at: { readonly item_id: string; readonly output_index: number }
  text: string
}

/** A provider's answer as the events of a Responses stream. The last one holds the whole answer. */
export async function* toEvents(events: AsyncIterable<StreamEvent>, id: string, model: string): AsyncGenerator<Json> {
  const output: Json[] = []
  const open = new Map<string, Slot>()
  const response = (status: string, more: Json = {}) => ({ id, object: "response", model, status, output, ...more })

  function* start(key: string, fields: Json) {
    // OpenAI refuses IDs it didn't give, and `unseal` recognises its own by their look.
    const item_id = `gw_${randomUUID()}`
    const slot = { item: { id: item_id, ...fields }, at: { item_id, output_index: output.length }, text: "" }
    output.push(slot.item)
    open.set(key, slot)
    yield { type: "response.output_item.added", output_index: slot.at.output_index, item: { ...slot.item } }
  }
  function* finish(key: string, fields: Json) {
    const { item, at } = open.get(key)!
    open.delete(key)
    Object.assign(item, fields)
    yield { type: "response.output_item.done", output_index: at.output_index, item }
  }
  function* keep(native: Native | undefined, of: string) {
    if (!native) return
    yield* start(of, WORDS.thought.item)
    yield* finish(of, { encrypted_content: pack(native, of) })
  }
  /** Not every provider says that something begins. */
  function* speak(kind: keyof typeof WORDS, key: string) {
    if (open.has(key)) return
    const { item, part, place, partEvent } = WORDS[kind]
    yield* start(key, item)
    yield { type: `${partEvent}.added`, ...open.get(key)!.at, ...place, part: part("") }
  }
  function* call(id: string, name: string) {
    if (!open.has(id)) yield* start(id, { type: "function_call", call_id: id, name, arguments: "" })
  }

  yield { type: "response.created", response: response("in_progress", { output: [] }) }
  for await (const event of events) {
    switch (event.type) {
      case "text-start":
      case "text-delta":
      case "text-end":
      case "reasoning-start":
      case "reasoning-delta":
      case "reasoning-end": {
        const kind = event.type.startsWith("text") ? "text" : "thought"
        const key = `${kind}:${event.id}`
        const { part, place, partEvent, textEvent } = WORDS[kind]
        yield* speak(kind, key)
        const slot = open.get(key)!
        if (event.type === "text-delta" || event.type === "reasoning-delta") {
          slot.text += event.text
          yield { type: `${textEvent}.delta`, ...slot.at, ...place, delta: event.text }
        }
        if (event.type !== "text-end" && event.type !== "reasoning-end") break
        const text = event.text ?? slot.text
        yield { type: `${textEvent}.done`, ...slot.at, ...place, text }
        yield { type: `${partEvent}.done`, ...slot.at, ...place, part: part(text) }
        if (kind === "text") {
          yield* finish(key, { content: [part(text)] })
          yield* keep(event.native, OF_TEXT)
        } else yield* finish(key, { summary: text ? [part(text)] : [], encrypted_content: pack(event.native) })
        break
      }
      case "tool-input-start":
        yield* call(event.id, event.name)
        break
      case "tool-input-delta":
        yield* call(event.id, event.name)
        yield { type: "response.function_call_arguments.delta", ...open.get(event.id)!.at, delta: event.text }
        break
      case "tool-call":
      case "tool-input-error": {
        yield* call(event.id, event.name)
        const written = event.type === "tool-call" ? JSON.stringify(event.input ?? {}) : event.raw
        yield { type: "response.function_call_arguments.done", ...open.get(event.id)!.at, arguments: written }
        yield* finish(event.id, { arguments: written, status: "completed" })
        if (event.type === "tool-call") yield* keep(event.native, event.id)
        break
      }
      case "finish": {
        if (event.reason === "error") throw new Error("The provider stopped with an error")
        const reason = INCOMPLETE[event.reason]
        const status = reason ? "incomplete" : "completed"
        const details = reason ? { incomplete_details: { reason } } : {}
        yield { type: `response.${status}`, response: response(status, { ...details, usage: usageOf(event.usage) }) }
      }
    }
  }
}
