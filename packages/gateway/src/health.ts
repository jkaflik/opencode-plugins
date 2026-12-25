import type { Reason, Refusal } from "./refusal"
import { nameOf, type Source } from "./settings"

export interface Health {
  readonly at: number
  readonly ok: boolean
  readonly ms?: number
  readonly code?: Reason
  readonly resetsAt?: number
}

/** How each source did the last time somebody asked it. It starts empty: after a restart nobody knows yet. */
export class HealthBook {
  private readonly last = new Map<string, Health>()

  note(source: Source, result: { readonly ms: number } | Refusal): Health {
    const health: Health =
      result instanceof Error
        ? { at: Date.now(), ok: false, code: result.reason ?? "refused", resetsAt: result.resetsAt?.getTime() }
        : { at: Date.now(), ok: true, ms: result.ms }
    this.last.set(nameOf(source), health)
    return health
  }

  /** Those worth showing. A limit that has renewed since then says nothing any more. */
  all(): Record<string, Health> {
    const now = Date.now()
    return Object.fromEntries(Array.from(this.last).filter(([, health]) => !health.resetsAt || health.resetsAt > now))
  }

  /** After a new key or sign-in, what was known about these is out of date. */
  forget(isTheirs: (source: string) => boolean) {
    for (const source of this.last.keys()) if (isTheirs(source)) this.last.delete(source)
  }
}
