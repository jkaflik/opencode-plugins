import { MAX_BODY } from "./handler"

type Handler = (request: Request, server: Bun.Server<unknown>) => Promise<Response>
interface Listener {
  readonly server: Bun.Server<unknown>
  readonly handlers: Handler[]
}

// Kept outside the module, so a reloaded plugin finds the listener its previous copy opened.
const LISTENERS = Symbol.for("opencode-gateway.listeners")
const shared = globalThis as { [LISTENERS]?: Map<number, Listener> }
const listeners = (shared[LISTENERS] ??= new Map())

/**
 * Serves `handler` until the returned function runs. OpenCode may load a project again before it unloads the old copy;
 * then both share the port, the newest answers, and the last one to go closes it. Closing frees the port at once and
 * lets answers that are still streaming finish.
 */
export function listen(hostname: string, port: number, handler: Handler) {
  const running = listeners.get(port)
  const handlers = running?.handlers ?? []
  const server =
    running?.server ??
    Bun.serve({
      hostname,
      port,
      // Otherwise Bun prints every answer that breaks off as an error of its own.
      development: false,
      // Which would also let another process listen here as well and take some of the requests.
      reusePort: false,
      // Bun answers a larger body itself, with a bare 413. Between the two limits the gateway explains.
      maxRequestBodySize: MAX_BODY + 24 * 1024 * 1024,
      fetch: (request, server) => handlers.at(-1)?.(request, server) ?? new Response(null, { status: 503 }),
      error: () => new Response(null, { status: 500 }),
    })
  handlers.push(handler)
  if (!running) {
    listeners.set(port, { server, handlers })
    console.log(`[gateway] listening on ${hostname}:${port}`)
  }

  return () => {
    handlers.splice(handlers.indexOf(handler), 1)
    if (handlers.length > 0) return
    listeners.delete(port)
    void server.stop()
    console.log(`[gateway] stopped listening on port ${port}`)
  }
}
