import { expect, test } from "bun:test"
import { runSocket } from "../src/socket.js"

test("Socket Mode acknowledges before handling and closes the socket on plugin unload", async () => {
  const nativeFetch = globalThis.fetch
  const nativeSocket = globalThis.WebSocket
  const controller = new AbortController()
  const connected = Promise.withResolvers()
  const received = Promise.withResolvers()
  const requests = [], writes = []
  let socket, closed = false, listener
  try {
    globalThis.fetch = async (url, init) => {
      requests.push([url, init.headers.authorization])
      return Response.json(url.endsWith("auth.test")
        ? { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" }
        : { ok: true, url: "wss://test.invalid/socket" })
    }
    globalThis.WebSocket = class {
      constructor() {
        socket = this
        queueMicrotask(() => this.onmessage({ data: JSON.stringify({ type: "hello" }) }))
      }
      send(data) { writes.push(JSON.parse(data)) }
      close() { closed = true; this.onclose() }
    }
    const identities = []
    listener = runSocket({ appToken: "xapp-test", botToken: "xoxb-test", signal: controller.signal,
      onIdentity: identity => identities.push(identity), status: value => { if (value === "Connected") connected.resolve() },
      handle: async (frame, ack) => {
        if (frame.payload.type === "view_submission") ack({ response_action: "errors", errors: { count: "Enter an integer." } })
        else received.resolve({ writes: [...writes], payload: frame.payload })
      }, report: received.reject })
    await connected.promise
    socket.onmessage({ data: JSON.stringify({ type: "interactive", envelope_id: "123", payload: { type: "block_actions" } }) })
    expect(await received.promise).toEqual({ writes: [{ envelope_id: "123" }], payload: { type: "block_actions" } })
    socket.onmessage({ data: JSON.stringify({ type: "interactive", envelope_id: "456", accepts_response_payload: true, payload: { type: "view_submission" } }) })
    expect(writes.slice(1)).toEqual([{ envelope_id: "456", payload: { response_action: "errors", errors: { count: "Enter an integer." } } }])
    expect(identities).toEqual([{ team: "T1", bot: "U1" }])
    expect(requests).toEqual([["https://slack.com/api/auth.test", "Bearer xoxb-test"], ["https://slack.com/api/apps.connections.open", "Bearer xapp-test"]])
  } finally {
    controller.abort()
    await listener
    globalThis.fetch = nativeFetch
    globalThis.WebSocket = nativeSocket
  }
  expect(closed).toBe(true)
})
