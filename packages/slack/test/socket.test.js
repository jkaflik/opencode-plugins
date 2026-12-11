import { expect, test } from "bun:test"
import { runSocket, slackApi } from "../src/socket.js"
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
