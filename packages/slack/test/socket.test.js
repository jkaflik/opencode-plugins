import { expect, test } from "bun:test"
import crypto from "node:crypto"
import net from "node:net"
import { setTimeout as delay } from "node:timers/promises"
import { listen, redactTokens, runSocket, slackApi } from "../src/socket.js"
import { slackDownload, slackUpload } from "../src/files.js"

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

test("slackApi encodes files.getUploadURLExternal as form-urlencoded and slackDownload/slackUpload enforce Slack URLs, scope checks, redirects, and limits", async () => {
  const nativeFetch = globalThis.fetch
  const seen = []
  try {
    globalThis.fetch = async (url, init) => {
      const href = typeof url === "string" ? url : url.href
      seen.push({ href, method: init.method, headers: init.headers, body: init.body })
      if (href === "https://slack.com/api/files.getUploadURLExternal") {
        return Response.json({ ok: true, upload_url: "https://files.slack.com/upload/v1/abc", file_id: "F1" })
      }
      if (href === "https://files.slack.com/upload/v1/abc") {
        return new Response("OK - 4", { status: 200 })
      }
      if (href === "https://files.slack.com/files-pri/T1/image.png") {
        return new Response(null, { status: 302, headers: { location: "https://cdn.example.invalid/image.png" } })
      }
      if (href === "https://cdn.example.invalid/image.png") {
        return new Response(Uint8Array.from([137, 80, 78, 71]), { status: 200, headers: { "content-type": "image/png" } })
      }
      if (href === "https://files.slack.com/files-pri/T1/login.png") {
        return new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } })
      }
      if (href === "https://files.slack.com/files-pri/T1/big.bin") {
        return new Response(new Uint8Array(64), { status: 200, headers: { "content-type": "application/octet-stream" } })
      }
      throw new Error(`Unexpected URL: ${href}`)
    }

    const controller = new AbortController()
    const ticket = await slackApi("files.getUploadURLExternal", "xoxb-test", { filename: "shot.png", length: 4 }, controller.signal)
    expect(ticket.file_id).toBe("F1")
    expect(seen[0].headers["content-type"]).toBe("application/x-www-form-urlencoded")
    expect(seen[0].body).toBe("filename=shot.png&length=4")

    await slackUpload(ticket.upload_url, Buffer.from([1, 2, 3, 4]), controller.signal)
    expect(seen[1].method).toBe("POST")
    expect(seen[1].headers["content-type"]).toBe("application/octet-stream")

    const downloaded = await slackDownload("https://files.slack.com/files-pri/T1/image.png", "xoxb-test", controller.signal, { expectedMime: "image/png", filename: "image.png" })
    expect(Buffer.from(downloaded.bytes)).toEqual(Buffer.from([137, 80, 78, 71]))
    expect(downloaded.mime).toBe("image/png")
    // Auth header is sent to *.slack.com, never forwarded to external redirect targets.
    expect(seen[2].headers.authorization).toBe("Bearer xoxb-test")
    expect(seen[3].headers.authorization).toBeUndefined()

    await expect(slackDownload("https://files.slack.com/files-pri/T1/login.png", "xoxb-test", controller.signal, { expectedMime: "image/png", filename: "login.png" })).rejects.toThrow("files:read")
    await expect(slackDownload("https://files.slack.com/files-pri/T1/big.bin", "xoxb-test", controller.signal, { maxBytes: 16 })).rejects.toThrow("limit")
    await expect(slackDownload("https://evil.invalid/file.png", "xoxb-test", controller.signal)).rejects.toThrow("Unexpected Slack file host")
    await expect(slackUpload("https://evil.invalid/upload", Buffer.from([1]), controller.signal)).rejects.toThrow("Unexpected Slack file host")
  } finally {
    globalThis.fetch = nativeFetch
  }
})

test("heartbeat terminates silent half-open sockets and reconnects automatically", async () => {
  const nativeFetch = globalThis.fetch
  const nativeSocket = globalThis.WebSocket
  const controller = new AbortController()
  const secondConnected = Promise.withResolvers()
  const secondPongSent = Promise.withResolvers()
  const sockets = []
  let listener
  try {
    globalThis.fetch = async url => Response.json(url.endsWith("auth.test")
      ? { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" }
      : { ok: true, url: `wss://test.invalid/socket-${sockets.length + 1}` })
    globalThis.WebSocket = class {
      constructor() {
        this.readyState = 1
        this.pings = 0
        this.terminated = false
        this.listeners = new Map()
        this.index = sockets.length
        sockets.push(this)
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "hello" }) }))
      }
      addEventListener(type, fn) {
        if (!this.listeners.has(type)) this.listeners.set(type, new Set())
        this.listeners.get(type).add(fn)
      }
      removeEventListener(type, fn) { this.listeners.get(type)?.delete(fn) }
      emit(type) { for (const fn of this.listeners.get(type) ?? []) fn({ type }) }
      ping() {
        this.pings++
        // First socket blackholes pings (simulating half-open TCP). Second socket replies with pong.
        if (this.index === 1) {
          queueMicrotask(() => { this.emit("pong"); secondPongSent.resolve() })
        }
      }
      send() {}
      close() { this.readyState = 2 /* intentionally stuck CLOSING */ }
      terminate() {
        this.terminated = true
        this.readyState = 3
        this.onclose?.({ code: 1006 })
      }
    }
    const statuses = []
    listener = runSocket({
      appToken: "xapp-test", botToken: "xoxb-test", signal: controller.signal,
      onIdentity: () => {},
      status: value => {
        statuses.push(value)
        if (value === "Connected" && sockets.length === 2) secondConnected.resolve()
      },
      handle: async () => {},
      report: () => {},
      log: () => {},
      timing: { heartbeatIntervalMs: 25, pongTimeoutMs: 25, initialBackoffMs: 10, maxBackoffMs: 50, closeGraceMs: 20, healthyResetMs: 500 },
    })
    await secondConnected.promise
    await secondPongSent.promise
    await delay(40)
    expect(sockets[0].pings).toBe(1)
    expect(sockets[0].terminated).toBe(true)
    expect(sockets[1].pings).toBeGreaterThanOrEqual(1)
    expect(sockets[1].terminated).toBe(false)
    expect(statuses).toContain("Retrying: Slack connection failed")
  } finally {
    controller.abort()
    await listener
    globalThis.fetch = nativeFetch
    globalThis.WebSocket = nativeSocket
  }
})

test("stalled close/terminate does not deadlock disconnect reconnect or abort", async () => {
  const nativeFetch = globalThis.fetch
  const nativeSocket = globalThis.WebSocket
  const controller = new AbortController()
  const reconnected = Promise.withResolvers()
  const sockets = []
  let listener
  try {
    globalThis.fetch = async url => Response.json(url.endsWith("auth.test")
      ? { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" }
      : { ok: true, url: "wss://test.invalid/socket" })
    globalThis.WebSocket = class {
      constructor() {
        this.readyState = 1
        this.terminated = false
        sockets.push(this)
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "hello" }) }))
      }
      send() {}
      // Deliberately never invokes onclose to simulate a completely stuck socket implementation.
      close() { this.readyState = 2 }
      terminate() { this.terminated = true; this.readyState = 3 }
    }
    const statuses = []
    listener = runSocket({
      appToken: "xapp-test", botToken: "xoxb-test", signal: controller.signal,
      onIdentity: () => {},
      status: value => {
        statuses.push(value)
        if (value === "Connected" && sockets.length === 1) {
          sockets[0].onmessage({ data: JSON.stringify({ type: "disconnect", reason: "refresh_requested" }) })
        }
        if (value === "Connected" && sockets.length === 2) reconnected.resolve()
      },
      handle: async () => {},
      report: () => {},
      log: () => {},
      timing: { closeGraceMs: 20, refreshDelayMs: 5, heartbeatIntervalMs: 5000 },
    })
    await reconnected.promise
    expect(sockets[0].terminated).toBe(true)
    expect(statuses).toContain("Reconnecting to Slack")
    expect(statuses).not.toContain("Retrying: Slack connection failed")
  } finally {
    controller.abort()
    await listener
    globalThis.fetch = nativeFetch
    globalThis.WebSocket = nativeSocket
  }
})

test("async view_submission keeps ACK open for validation payloads and falls back on deadline", async () => {
  const nativeFetch = globalThis.fetch
  const nativeSocket = globalThis.WebSocket
  const controller = new AbortController()
  const connected = Promise.withResolvers()
  const ackedValidation = Promise.withResolvers()
  const ackedTimeout = Promise.withResolvers()
  const writes = []
  let socket, listener
  try {
    globalThis.fetch = async url => Response.json(url.endsWith("auth.test")
      ? { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" }
      : { ok: true, url: "wss://test.invalid/socket" })
    globalThis.WebSocket = class {
      constructor() {
        this.readyState = 1
        socket = this
        queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "hello" }) }))
      }
      send(data) {
        const parsed = JSON.parse(data)
        writes.push(parsed)
        if (parsed.envelope_id === "env-async") ackedValidation.resolve(parsed)
        if (parsed.envelope_id === "env-slow") ackedTimeout.resolve(parsed)
      }
      close() { this.readyState = 3; this.onclose?.({ code: 1000 }) }
    }
    listener = runSocket({
      appToken: "xapp-test", botToken: "xoxb-test", signal: controller.signal,
      onIdentity: () => {},
      status: value => { if (value === "Connected") connected.resolve() },
      handle: async (frame, ack) => {
        if (frame.envelope_id === "env-async") {
          await delay(15)
          ack({ response_action: "errors", errors: { path: "Required" } })
        } else {
          await delay(200)
        }
      },
      report: () => {},
      log: () => {},
      timing: { ackTimeoutMs: 30 },
    })
    await connected.promise
    socket.onmessage({ data: JSON.stringify({ type: "interactive", envelope_id: "env-async", accepts_response_payload: true, payload: { type: "view_submission" } }) })
    expect(await ackedValidation.promise).toEqual({
      envelope_id: "env-async",
      payload: { response_action: "errors", errors: { path: "Required" } },
    })
    socket.onmessage({ data: JSON.stringify({ type: "interactive", envelope_id: "env-slow", accepts_response_payload: true, payload: { type: "view_submission" } }) })
    expect(await ackedTimeout.promise).toEqual({ envelope_id: "env-slow" })
  } finally {
    controller.abort()
    await listener
    globalThis.fetch = nativeFetch
    globalThis.WebSocket = nativeSocket
  }
})

test("disconnect too_many_connections does not reset backoff on immediate hello", async () => {
  const nativeFetch = globalThis.fetch
  const nativeSocket = globalThis.WebSocket
  const controller = new AbortController()
  const thirdAttempt = Promise.withResolvers()
  const attemptTimes = []
  let listener
  try {
    globalThis.fetch = async url => Response.json(url.endsWith("auth.test")
      ? { ok: true, team_id: "T1", user_id: "U1", bot_id: "B1" }
      : { ok: true, url: "wss://test.invalid/socket" })
    globalThis.WebSocket = class {
      constructor() {
        attemptTimes.push(Date.now())
        if (attemptTimes.length === 3) thirdAttempt.resolve()
        queueMicrotask(() => {
          this.onmessage?.({ data: JSON.stringify({ type: "hello" }) })
          this.onmessage?.({ data: JSON.stringify({ type: "disconnect", reason: "too_many_connections" }) })
        })
      }
      send() {}
      close() { this.onclose?.({ code: 1000 }) }
    }
    const statuses = []
    listener = runSocket({
      appToken: "xapp-test", botToken: "xoxb-test", signal: controller.signal,
      onIdentity: () => {},
      status: value => statuses.push(value),
      handle: async () => {},
      report: () => {},
      log: () => {},
      timing: { initialBackoffMs: 25, maxBackoffMs: 200, healthyResetMs: 5000 },
    })
    await thirdAttempt.promise
    const gap1 = attemptTimes[1] - attemptTimes[0]
    const gap2 = attemptTimes[2] - attemptTimes[1]
    expect(gap2).toBeGreaterThan(gap1)
    expect(statuses).toContain("Retrying: too many Slack socket connections")
  } finally {
    controller.abort()
    await listener
    globalThis.fetch = nativeFetch
    globalThis.WebSocket = nativeSocket
  }
})

test("slackApi bounds 429 retries, handles Retry-After: 0, GET params, invalid JSON, and token redaction", async () => {
  const nativeFetch = globalThis.fetch
  try {
    let calls = 0
    globalThis.fetch = async (url, init) => {
      calls++
      expect(init.headers["content-type"]).toBeUndefined()
      expect(url).toBe("https://slack.com/api/conversations.info?channel=C1")
      if (calls === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0" } })
      return Response.json({ ok: true, channel: { id: "C1" } })
    }
    const info = await slackApi("conversations.info", "xoxb-secret-123", { channel: "C1", cursor: undefined })
    expect(info.channel.id).toBe("C1")
    expect(calls).toBe(2)

    let rateLimitCalls = 0
    globalThis.fetch = async () => {
      rateLimitCalls++
      return new Response("too many", { status: 429, headers: { "retry-after": "0.01" } })
    }
    await expect(slackApi("chat.postMessage", "xoxb-secret-123", { channel: "C1", text: "hi" }, undefined, { maxRetries: 2 }))
      .rejects.toMatchObject({ code: "rate_limited", status: 429 })
    expect(rateLimitCalls).toBe(3)

    globalThis.fetch = async () => new Response("<html>not json</html>", { status: 200 })
    await expect(slackApi("auth.test", "xoxb-secret-123", {})).rejects.toThrow("auth.test: invalid JSON response")

    expect(redactTokens("failed with xapp-1-abc-123 and xoxb-999-xyz")).toBe("failed with [redacted-token] and [redacted-token]")
  } finally {
    globalThis.fetch = nativeFetch
  }
})

test("real Bun WebSocket heartbeat terminates a blackholed half-open TCP socket promptly", async () => {
  const sockets = new Set()
  const server = net.createServer(sock => {
    sockets.add(sock)
    sock.once("data", buf => {
      const match = /Sec-WebSocket-Key:\s*(.+)\r\n/i.exec(buf.toString())
      if (!match) return sock.destroy()
      const accept = crypto.createHash("sha1")
        .update(`${match[1].trim()}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest("base64")
      const hello = Buffer.from(JSON.stringify({ type: "hello" }))
      const frame = Buffer.concat([Buffer.from([0x81, hello.length]), hello])
      sock.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      )
      sock.write(frame)
      // Simulate silent half-open TCP drop: stop reading/responding to ping or close frames.
      sock.pause()
    })
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  const { port } = server.address()
  let becameReady = false
  const started = Date.now()
  try {
    await expect(listen(`ws://127.0.0.1:${port}`, new AbortController().signal, {
      ready: () => { becameReady = true },
      handle: async () => {},
      report: () => {},
      log: () => {},
      timing: { helloTimeoutMs: 500, heartbeatIntervalMs: 40, pongTimeoutMs: 40, closeGraceMs: 100 },
    })).rejects.toMatchObject({ code: "heartbeat_timeout" })
    expect(becameReady).toBe(true)
  expect(Date.now() - started).toBeLessThan(1000)
  } finally {
    for (const sock of sockets) sock.destroy()
    await new Promise(resolve => server.close(resolve))
  }
})
