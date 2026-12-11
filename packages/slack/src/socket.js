import { setTimeout as delay } from "node:timers/promises"

const GET_METHODS = new Set([
  "conversations.info",
  "conversations.members",
  "conversations.replies",
  "users.conversations",
  "chat.getPermalink",
])
const FORM_METHODS = new Set(["files.getUploadURLExternal"])

const TOKEN_PATTERN = /\b(?:xapp|xox[a-z])-[A-Za-z0-9-]+\b/g
export const redactTokens = text => String(text ?? "").replace(TOKEN_PATTERN, "[redacted-token]")

const jitter = maxMs => (maxMs > 0 ? Math.floor(Math.random() * maxMs) : 0)

export async function slackApi(method, token, body = {}, signal, { maxRetries = 3, timeoutMs = 12000 } = {}) {
  const get = GET_METHODS.has(method)
  const form = FORM_METHODS.has(method)
  const params = new URLSearchParams()
  if ((get || form) && body) {
    for (const [key, value] of Object.entries(body)) {
      if (value !== undefined && value !== null) params.set(key, String(value))
    }
  }
  const qs = get ? params.toString() : ""
  const url = `https://slack.com/api/${method}${qs ? `?${qs}` : ""}`
  const headers = get
    ? { authorization: `Bearer ${token}` }
    : {
        authorization: `Bearer ${token}`,
        "content-type": form ? "application/x-www-form-urlencoded" : "application/json; charset=utf-8",
      }
  const serialized = get ? undefined : form ? params.toString() : JSON.stringify(body ?? {})

  for (let attempt = 0; ; attempt++) {
    const signals = [AbortSignal.timeout(timeoutMs)]
    if (signal) signals.push(signal)
    const response = await fetch(url, {
      method: get ? "GET" : "POST",
      redirect: "error",
      headers,
      body: serialized,
      signal: AbortSignal.any(signals),
    })
    if (response.status === 429) {
      const rawRetryAfter = response.headers.get("retry-after")
      await response.body?.cancel().catch(() => {})
      if (attempt < maxRetries) {
        const parsed = rawRetryAfter !== null ? Number(rawRetryAfter) : NaN
        let waitMs
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 60) {
          waitMs = parsed === 0 ? 500 + jitter(250) : parsed * 1000
        } else if (rawRetryAfter === null || !Number.isFinite(parsed)) {
          waitMs = Math.min(10000, 1000 * 2 ** attempt) + jitter(250)
        }
        if (waitMs !== undefined) {
          await delay(waitMs, undefined, { signal })
          // Slack explicitly declined the request. Retry only after its advertised cooldown.
          continue
        }
      }
      throw Object.assign(new Error(`${method}: HTTP 429`), { status: 429, code: "rate_limited" })
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      throw Object.assign(new Error(`${method}: HTTP ${response.status}`), { status: response.status })
    }
    let data
    try { data = await response.json() }
    catch (cause) { throw Object.assign(new Error(`${method}: invalid JSON response`), { cause }) }
    if (!data || typeof data !== "object") throw new Error(`${method}: invalid response payload`)
    if (!data.ok) {
      const code = typeof data.error === "string" && /^[\w_]+$/.test(data.error) ? data.error : "slack_api_error"
      throw Object.assign(new Error(`${method}: ${code}`), { code })
    }
    return data
  }
}

const DEFAULT_TIMING = {
  helloTimeoutMs: 15000,
  heartbeatIntervalMs: 20000,
  pongTimeoutMs: 10000,
  closeGraceMs: 3000,
  ackTimeoutMs: 2500,
  healthyResetMs: 15000,
  initialBackoffMs: 1000,
  maxBackoffMs: 30000,
  refreshDelayMs: null,
}

export function listen(url, signal, { ready, handle, report, log, timing = DEFAULT_TIMING }) {
  if (signal.aborted) return Promise.resolve({ reason: "aborted" })
  const { helloTimeoutMs, heartbeatIntervalMs, pongTimeoutMs, closeGraceMs, ackTimeoutMs } = { ...DEFAULT_TIMING, ...timing }
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    let settled = false
    let receivedHello = false
    let pending = null
    let helloTimer = null
    let idleTimer = null
    let pongTimer = null
    let closeTimer = null
    const ackTimers = new Set()

    function clearTimers() {
      clearTimeout(helloTimer); helloTimer = null
      clearTimeout(idleTimer); idleTimer = null
      clearTimeout(pongTimer); pongTimer = null
      clearTimeout(closeTimer); closeTimer = null
      for (const timer of ackTimers) clearTimeout(timer)
      ackTimers.clear()
    }

    function settle(error, result) {
      if (settled) return
      settled = true
      clearTimers()
      signal.removeEventListener("abort", onAbort)
      ws.removeEventListener?.("pong", markActivity)
      ws.removeEventListener?.("ping", markActivity)
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      if (error) reject(error)
      else resolve(result)
    }

    function scheduleHeartbeat() {
      if (settled || !receivedHello || typeof ws.ping !== "function") return
      clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        if (settled || pongTimer) return
        if (ws.readyState !== undefined && ws.readyState !== 1) {
          log?.("warn", `Slack socket no longer open (readyState=${ws.readyState}); terminating`)
          forceClose(Object.assign(new Error("Slack socket not open"), { code: "socket_not_open" }))
          return
        }
        try {
          ws.ping()
        } catch (cause) {
          log?.("warn", "Slack socket ping failed; terminating", cause)
          forceClose(Object.assign(new Error("Slack socket ping failed"), { code: "ping_failed", cause }))
          return
        }
        pongTimer = setTimeout(() => {
          log?.("warn", `Slack socket heartbeat timed out after ${pongTimeoutMs}ms; terminating`)
          forceClose(Object.assign(new Error("Slack socket heartbeat timeout"), { code: "heartbeat_timeout" }))
        }, pongTimeoutMs)
      }, heartbeatIntervalMs)
    }

    function markActivity() {
      if (settled) return
      if (pongTimer) { clearTimeout(pongTimer); pongTimer = null }
      scheduleHeartbeat()
    }

    function gracefulClose(error, result) {
      if (settled) return
      if (!pending) pending = { error, result }
      clearTimeout(helloTimer); helloTimer = null
      clearTimeout(idleTimer); idleTimer = null
      clearTimeout(pongTimer); pongTimer = null
      try { ws.close() } catch { /* ignore */ }
      if (!settled && !closeTimer) {
        closeTimer = setTimeout(() => {
          try { ws.terminate?.() } catch { /* ignore */ }
          settle(pending.error, pending.result)
        }, closeGraceMs)
      }
    }

    function forceClose(error, result, graceMs = Math.min(closeGraceMs, 250)) {
      if (settled) return
      if (!pending) pending = { error, result }
      clearTimeout(helloTimer); helloTimer = null
      clearTimeout(idleTimer); idleTimer = null
      clearTimeout(pongTimer); pongTimer = null
      try {
        if (typeof ws.terminate === "function") ws.terminate()
        else ws.close()
      } catch { /* ignore */ }
      if (!settled && !closeTimer) {
        closeTimer = setTimeout(() => settle(pending.error, pending.result), graceMs)
      }
    }

    function onAbort() {
      forceClose(null, { reason: "aborted" }, Math.min(closeGraceMs, 100))
    }

    helloTimer = setTimeout(() => {
      log?.("warn", `Timed out waiting for Slack hello after ${helloTimeoutMs}ms`)
      forceClose(Object.assign(new Error("Slack socket hello timeout"), { code: "hello_timeout" }))
    }, helloTimeoutMs)

    signal.addEventListener("abort", onAbort, { once: true })
    ws.addEventListener?.("pong", markActivity)
    ws.addEventListener?.("ping", markActivity)

    ws.onmessage = ({ data }) => {
      if (settled || signal.aborted) return
      markActivity()
      let frame
      try { frame = JSON.parse(typeof data === "string" ? data : String(data)) } catch { return }
      if (frame.type === "hello") {
        if (!receivedHello) {
          receivedHello = true
          clearTimeout(helloTimer); helloTimer = null
          scheduleHeartbeat()
          ready(frame)
        }
        return
      }
      if (frame.type === "disconnect") {
        const reason = typeof frame.reason === "string" ? frame.reason : "disconnect"
        log?.("info", `Slack requested disconnect (${reason})`)
        if (reason === "refresh_requested" || reason === "warning") {
          gracefulClose(null, { reason })
        } else {
          gracefulClose(Object.assign(new Error(`Slack socket disconnected (${reason})`), { code: reason }))
        }
        return
      }
      if (!frame.envelope_id) return
      let acknowledged = false
      function ack(payload) {
        if (acknowledged) return
        acknowledged = true
        if (ws.readyState !== undefined && ws.readyState !== 1) return
        try {
          ws.send(JSON.stringify({ envelope_id: frame.envelope_id, ...(payload ? { payload } : {}) }))
        } catch (error) {
          report(error)
        }
      }
      // Only modal submissions need a synchronous or short-async validation result or replacement view in their ACK.
      const expectsResponsePayload = frame.payload?.type === "view_submission" && Boolean(frame.accepts_response_payload)
      if (!expectsResponsePayload) {
        ack()
        try {
          const work = handle(frame, ack)
          void Promise.resolve(work).catch(report)
        } catch (error) { report(error) }
        return
      }
      const ackTimer = setTimeout(() => {
        ackTimers.delete(ackTimer)
        ack()
      }, ackTimeoutMs)
      ackTimers.add(ackTimer)
      try {
        const work = handle(frame, ack)
        void Promise.resolve(work).catch(report).finally(() => {
          clearTimeout(ackTimer)
          ackTimers.delete(ackTimer)
          ack()
        })
      } catch (error) {
        clearTimeout(ackTimer)
        ackTimers.delete(ackTimer)
        ack()
        report(error)
      }
    }

    ws.onerror = event => {
      if (settled || signal.aborted) return
      const detail = event?.message ? `: ${event.message}` : ""
      log?.("warn", `Slack socket error${detail}`)
      forceClose(Object.assign(new Error(`Slack socket error${detail}`), { code: "socket_error" }))
    }

    ws.onclose = event => {
      if (settled) return
      if (signal.aborted) {
        settle(null, { reason: "aborted" })
        return
      }
      if (pending) {
        settle(pending.error, pending.result)
        return
      }
      const code = event?.code
      const reason = typeof event?.reason === "string" && event.reason ? ` (${event.reason})` : ""
      log?.("warn", `Slack socket closed unexpectedly (code ${code ?? "unknown"})${reason}`)
      settle(Object.assign(new Error(`Slack socket disconnected (code ${code ?? "unknown"})`), {
        code: "disconnected", closeCode: code, closeReason: event?.reason,
      }))
    }

    if (signal.aborted) onAbort()
  })
}

export async function runSocket({ appToken, botToken, signal, onIdentity, handle, status, report, log, timing }) {
  const cfg = { ...DEFAULT_TIMING, ...timing }
  let backoff = cfg.initialBackoffMs
  let fastRefreshes = 0
  while (!signal.aborted) {
    let healthyTimer = null
    try {
      status("Connecting to Slack")
      const auth = await slackApi("auth.test", botToken, {}, signal)
      if (!auth.team_id || !auth.user_id || !auth.bot_id) throw new Error("Invalid Slack bot identity")
      await onIdentity({ team: auth.team_id, bot: auth.user_id })
      const { url } = await slackApi("apps.connections.open", appToken, {}, signal)
      if (typeof url !== "string" || !URL.canParse(url) || new URL(url).protocol !== "wss:") {
        throw new Error("Invalid Slack socket URL")
      }
      const outcome = await listen(url, signal, {
        ready: () => {
          status("Connected")
          log?.("info", "Connected to Slack Socket Mode")
          clearTimeout(healthyTimer)
          healthyTimer = setTimeout(() => {
            backoff = cfg.initialBackoffMs
            fastRefreshes = 0
          }, cfg.healthyResetMs)
        },
        handle,
        report,
        log,
        timing: cfg,
      })
      clearTimeout(healthyTimer); healthyTimer = null
      if (signal.aborted) return
      if (outcome?.reason === "refresh_requested" || outcome?.reason === "warning") {
        status("Reconnecting to Slack")
        fastRefreshes++
        const waitMs = fastRefreshes > 2
          ? Math.min(cfg.maxBackoffMs, cfg.initialBackoffMs * 2 ** (fastRefreshes - 2))
          : (cfg.refreshDelayMs ?? (100 + jitter(400)))
        if (waitMs > 0) await delay(waitMs, undefined, { signal }).catch(() => {})
        continue
      }
    } catch (error) {
      clearTimeout(healthyTimer); healthyTimer = null
      if (signal.aborted) return
      const msg = redactTokens(error?.message ?? error)
      if (error?.code === "link_disabled") {
        status("Retrying: Slack Socket Mode is disabled")
      } else if (error?.code === "too_many_connections") {
        status("Retrying: too many Slack socket connections")
      } else if (/token|auth|invalid_auth|not_authed|account_inactive|token_revoked/i.test(msg)) {
        status("Retrying: check Slack credentials")
      } else {
        status("Retrying: Slack connection failed")
      }
      log?.("warn", `Slack socket cycle failed (${msg}); retrying in ${backoff}ms`)
      await delay(backoff + jitter(Math.min(500, Math.floor(backoff / 4))), undefined, { signal }).catch(() => {})
      backoff = Math.min(cfg.maxBackoffMs, backoff * 2)
    }
  }
}
