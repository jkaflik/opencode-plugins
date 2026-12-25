export type Json = Record<string, unknown>

/** The value as an object to look into, or an empty one. */
export function object(value: unknown): Json {
  return isObject(value) ? value : {}
}

const isObject = (value: unknown): value is Json => typeof value === "object" && value !== null && !Array.isArray(value)

/** `over` on top of `base`, field by field also inside. */
export function merge(base: Json | undefined, over: Json | undefined): Json {
  const merged = { ...base }
  for (const [name, value] of Object.entries(over ?? {})) {
    const below = merged[name]
    merged[name] = isObject(below) && isObject(value) ? merge(below, value) : value
  }
  return merged
}

/** The object in `text`, or an empty one: an error body may be anything, including HTML. */
export function parseObject(text: string): Json {
  try {
    return object(JSON.parse(text))
  } catch {
    return {}
  }
}
