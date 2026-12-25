import { createHash } from "node:crypto"
import { object, type Json } from "./json"
import { EFFORTS, isEffort, nameOf, type Effort, type Source } from "./settings"

// A conversation may go to a different source than a moment ago, so each request is made to fit the one it goes to.

/** What a request holds besides text, in the words of OpenCode's catalog. */
export function attachments(payload: Json) {
  const kinds = new Set<"image" | "pdf">()
  const look = (parts: unknown) => {
    if (!Array.isArray(parts)) return
    for (const { type } of parts.map(object)) {
      if (type === "input_image" || type === "image_url") kinds.add("image")
      if (type === "input_file" || type === "file") kinds.add("pdf")
    }
  }
  for (const messages of [payload.input, payload.messages])
    if (Array.isArray(messages))
      for (const message of messages.map(object)) {
        look(message.content)
        // Such as a picture that a tool has read.
        look(message.output)
      }
  return kinds
}

/** The supported effort closest to the wanted one, rather shorter than longer. */
export function nearestEffort(wanted: Effort, supported: readonly string[]): Effort | undefined {
  const place = (effort: Effort) => EFFORTS.indexOf(effort)
  const known = supported.filter(isEffort).filter(effort => wanted === "none" || effort !== "none")
  return known.sort((a, b) => Math.abs(place(a) - place(wanted)) - Math.abs(place(b) - place(wanted)) || place(a) - place(b))[0]
}

/**
 * The request with an effort the source knows: the person's choice, or else the model's own setting. `supported` is
 * missing when the catalog doesn't know the source; then the provider decides.
 */
export function withEffort(payload: Json, chat: boolean, usual: Effort | undefined, supported: readonly string[] | undefined) {
  const reasoning = object(payload.reasoning)
  const chosen = chat ? payload.reasoning_effort : reasoning.effort
  const wanted = chosen ?? usual
  const effort = isEffort(wanted) && supported ? nearestEffort(wanted, supported) : wanted
  if (effort === chosen) return payload
  if (chat) {
    const { reasoning_effort, ...rest } = payload
    return effort ? { ...rest, reasoning_effort: effort } : rest
  }
  const { effort: _, ...others } = reasoning
  const next = effort ? { ...others, effort } : others
  const { reasoning: __, ...rest } = payload
  return Object.keys(next).length > 0 ? { ...rest, reasoning: next } : rest
}

/** Marks what only this source can read later. */
export const sealOf = (source: Source) =>
  `gw-${createHash("sha256").update(nameOf(source)).digest("hex").slice(0, 8)}:`

// A quote inside a text is escaped, so this never matches what somebody wrote.
const SEALED = /("encrypted_content"\s*:\s*")(?!")/g

/** Marks the encrypted thoughts in the events of an answer. The bytes around them stay as they came. */
export function seal(events: Buffer, mark: string) {
  if (!events.includes('"encrypted_content"')) return events
  return Buffer.from(events.toString("latin1").replace(SEALED, `$1${mark}`), "latin1")
}

const OPENAI_ID = /^(msg|fc|rs|ctc|ig|cmp)_/

/**
 * The history of a conversation as this source can read it. Thoughts come back encrypted, and a provider refuses the
 * whole request over ones that aren't its own, so those of other sources are left out. `readsThoughts` is whether it
 * takes thoughts in plain text from others.
 */
export function unseal(input: unknown, mark: string, readsThoughts: boolean) {
  if (!Array.isArray(input)) return input
  return input.flatMap(item => {
    const { type, encrypted_content: sealed, id } = object(item)
    if (type === "reasoning" || type === "compaction") {
      if (typeof sealed !== "string" || !sealed) return readsThoughts ? [item] : []
      return sealed.startsWith(mark) ? [{ ...item, encrypted_content: sealed.slice(mark.length) }] : []
    }
    if (typeof id !== "string" || OPENAI_ID.test(id)) return [item]
    // OpenAI refuses IDs that others gave, and needs none.
    const { id: _, ...rest } = item
    return [rest]
  })
}
