import { expect, test } from "bun:test"
import { setTimeout as delay } from "node:timers/promises"
import { runConnectionCycle } from "../src/server.js"
import { initial, validate } from "../src/settings.js"

function makeEventStream() {
  const queue = []
  let waiter = null
  let done = false
  let activityCb = null
  return {
    push(event) {
      activityCb?.()
      if (waiter) { const w = waiter; waiter = null; w.resolve({ done: false, value: event }) }
      else queue.push(event)
    },
    heartbeat() { activityCb?.() },
    end() {
      done = true
      if (waiter) { const w = waiter; waiter = null; w.resolve({ done: true, value: undefined }) }
    },
    subscribe({ signal, onActivity }) {
      activityCb = onActivity
      return {
        [Symbol.asyncIterator]() {
          return {
            next() {
              if (signal.aborted) return Promise.resolve({ done: true, value: undefined })
              if (queue.length) return Promise.resolve({ done: false, value: queue.shift() })
              if (done) return Promise.resolve({ done: true, value: undefined })
              waiter = Promise.withResolvers()
              signal.addEventListener("abort", () => {
                if (waiter) { const w = waiter; waiter = null; w.resolve({ done: true, value: undefined }) }
              }, { once: true })
              return waiter.promise
            },
          }
        },
      }
    },
  }
}

test("runConnectionCycle aborts when server.connected handshake times out", async () => {
  const stream = makeEventStream()
  const statuses = []
  const logs = []
  await runConnectionCycle({
    client: { event: stream },
    signal: new AbortController().signal,
    startSocket: () => { throw new Error("should not start socket") },
    createBridgeForIdentity: () => { throw new Error("should not create bridge") },
    setStatus: value => statuses.push(value),
    report: () => {},
    log: (level, msg) => logs.push([level, msg]),
    timing: { connectTimeoutMs: 25, idleTimeoutMs: 100 },
  })
  expect(statuses).toContain("Reconnecting to OpenCode service")
  expect(logs.some(([, msg]) => msg.includes("server.connected"))).toBe(true)
})

test("runConnectionCycle aborts stalled SSE stream after idle timeout while heartbeats keep it alive", async () => {
  const stream = makeEventStream()
  const statuses = []
  let socketAborted = false
  const cycle = runConnectionCycle({
    client: { event: stream },
    signal: new AbortController().signal,
    startSocket: ({ signal }) => new Promise(resolve => {
      signal.addEventListener("abort", () => { socketAborted = true; resolve() }, { once: true })
    }),
    createBridgeForIdentity: () => ({ event: async () => {}, pending: async () => {} }),
    setStatus: value => statuses.push(value),
    report: () => {},
    log: () => {},
    timing: { connectTimeoutMs: 100, idleTimeoutMs: 45 },
  })
  stream.push({ type: "server.connected", data: {} })
  await delay(25)
  stream.heartbeat()
  await delay(25)
  expect(socketAborted).toBe(false)
  await cycle
  expect(socketAborted).toBe(true)
  expect(statuses.at(-1)).toBe("Reconnecting to OpenCode service")
})

test("runConnectionCycle buffers events until onIdentity creates bridge and ignores duplicate server.connected", async () => {
  const stream = makeEventStream()
  const delivered = []
  const ready = Promise.withResolvers()
  const secondDelivered = Promise.withResolvers()
  let socketStarts = 0
  const cycle = runConnectionCycle({
    client: { event: stream },
    signal: new AbortController().signal,
    startSocket: ({ signal, onIdentity }) => {
      socketStarts++
      return (async () => {
        await ready.promise
        await onIdentity({ team: "T1", bot: "UB" })
        await new Promise(resolve => signal.addEventListener("abort", resolve, { once: true }))
      })()
    },
    createBridgeForIdentity: () => ({
      pending: async () => {},
      event: async ev => {
        delivered.push(ev.type)
        if (ev.type === "session.execution.succeeded") secondDelivered.resolve()
      },
    }),
    setStatus: () => {},
    report: err => { throw err },
    log: () => {},
    timing: { connectTimeoutMs: 200, idleTimeoutMs: 500 },
  })

  stream.push({ type: "server.connected", data: {} })
  // Events arriving before onIdentity resolves must be buffered, not dropped.
  stream.push({ type: "session.inbox.delivered", data: { sessionID: "s1", inboxID: "m1" } })
  // Duplicate server.connected with missing data must not crash or start a second socket.
  stream.push({ type: "server.connected" })
  stream.push({ type: "session.step.ended", data: { sessionID: "s1", assistantMessageID: "a1", finish: "stop" } })

  ready.resolve()
  await delay(10)
  stream.push({ type: "session.execution.succeeded", data: { sessionID: "s1" } })
  await secondDelivered.promise
  stream.end()
  await cycle

  expect(socketStarts).toBe(1)
  expect(delivered).toEqual(["session.inbox.delivered", "session.step.ended", "session.execution.succeeded"])
})

test("SLACK_TOKENS_FROM_ENV never persists tokens in SQLite and allows enabling before pod restart", () => {
  const next = validate(
    { enabled: true, users: "U12345", channels: "", agent: "", revision: 0, appToken: "xapp-secret", botToken: "xoxb-secret" },
    { ...initial, appToken: "xapp-old", botToken: "xoxb-old" },
    { SLACK_TOKENS_FROM_ENV: "1" },
  )
  expect(next.appToken).toBe("")
  expect(next.botToken).toBe("")
  expect(next.enabled).toBe(true)
  expect(next.users).toBe("U12345")
})
