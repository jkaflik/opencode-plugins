export type Json = Record<string, unknown>

/** The value as an object to look into, or an empty one. */
export function object(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : {}
}

/** The object in `text`, or an empty one: an error body may be anything, including HTML. */
export function parseObject(text: string): Json {
  try {
    return object(JSON.parse(text))
  } catch {
    return {}
  }
}
