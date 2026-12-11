import { setTimeout as delay } from "node:timers/promises"

const getMethods = new Set(["conversations.info", "conversations.members", "conversations.replies", "users.conversations", "chat.getPermalink"])
const formMethods = new Set(["files.getUploadURLExternal"])

export async function slackApi(method, token, body, signal) {
  const get = getMethods.has(method)
  const form = formMethods.has(method)
  const params = () => new URLSearchParams(Object.entries(body ?? {})
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]))
  const response = await fetch(`https://slack.com/api/${method}${get ? `?${params()}` : ""}`, {
    method: get ? "GET" : "POST", redirect: "error",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
    },
    body: get ? undefined : form ? params().toString() : JSON.stringify(body),
    signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  })
  if (response.status === 429) {
    const seconds = Number(response.headers.get("retry-after"))
    if (seconds > 0 && seconds <= 60) {
      await delay(seconds * 1000, undefined, { signal })
      // Slack explicitly declined the request. Retry only after its advertised cooldown.
      return slackApi(method, token, body, signal)
    }
  }
  if (!response.ok) throw new Error(`${method}: HTTP ${response.status}`)
  const data = await response.json()
  if (!data.ok) {
    const code = /^[\w_]+$/.test(data.error) ? data.error : "slack_api_error"
    throw Object.assign(new Error(`${method}: ${code}`), { code })
  }
  return data
}

function listen(url, signal, ready, handle, report) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url)
    const close = () => ws.close()
    const timer = setTimeout(close, 15000)
    signal.addEventListener("abort", close, { once: true })
    ws.onmessage = ({ data }) => {
      if (signal.aborted) return
      let frame
      try { frame = JSON.parse(data) } catch { return }
      if (frame.type === "hello") { clearTimeout(timer); ready(); return }
      if (frame.type === "disconnect") { close(); return }
      if (!frame.envelope_id) return
      let acknowledged = false
      function ack(payload) {
        if (acknowledged) return
        acknowledged = true
        ws.send(JSON.stringify({ envelope_id: frame.envelope_id, ...(payload ? { payload } : {}) }))
      }
      // Only modal submissions need a synchronous validation result or replacement view in their ACK.
      if (frame.payload?.type !== "view_submission" || !frame.accepts_response_payload) ack()
      try {
        const work = handle(frame, ack)
        ack()
        void work.catch(report)
      } catch (error) { ack(); report(error) }
    }
    ws.onerror = close
    ws.onclose = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", close)
      signal.aborted ? resolve() : reject(new Error("Slack socket disconnected"))
    }
    if (signal.aborted) close()
  })
}

export async function runSocket({ appToken, botToken, signal, onIdentity, handle, status, report }) {
  let backoff = 1000
  while (!signal.aborted) {
    try {
      status("Connecting to Slack")
      const auth = await slackApi("auth.test", botToken, {}, signal)
      if (!auth.team_id || !auth.user_id || !auth.bot_id) throw new Error("Invalid Slack bot identity")
      await onIdentity({ team: auth.team_id, bot: auth.user_id })
      const { url } = await slackApi("apps.connections.open", appToken, {}, signal)
      if (new URL(url).protocol !== "wss:") throw new Error("Invalid Slack socket URL")
      await listen(url, signal, () => { backoff = 1000; status("Connected") }, handle, report)
    } catch (error) {
      if (signal.aborted) return
      status(`Retrying: ${error.message.includes("token") || error.message.includes("auth") ? "check Slack credentials" : "Slack connection failed"}`)
      await delay(backoff, undefined, { signal }).catch(() => {})
      backoff = Math.min(30000, backoff * 2)
    }
  }
}
