import { createHmac, timingSafeEqual } from "node:crypto"

export interface Delivery {
  key: string
  thread: string
  action: "created" | "prompted" | "stop"
  text: string
  title: string
}

export function receiver(config: { secret: string; organization: string; client: string }, accept: (event: Delivery) => void) {
  return async (request: Request): Promise<Response> => {
    if (new URL(request.url).pathname !== "/hooks/linear") return new Response(null, { status: 404 })
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { Allow: "POST" } })
    const signature = request.headers.get("linear-signature")
    if (!signature || !/^[a-f\d]{64}$/i.test(signature)) return new Response(null, { status: 401 })
    const bytes = Buffer.from(await request.arrayBuffer())
    const expected = createHmac("sha256", config.secret).update(bytes).digest()
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return new Response(null, { status: 401 })

    let payload
    try { payload = JSON.parse(bytes.toString("utf8")) } catch { return new Response(null, { status: 400 }) }
    if (!Number.isSafeInteger(payload?.webhookTimestamp) || Math.abs(Date.now() - payload.webhookTimestamp) > 60_000) {
      return new Response(null, { status: 401 })
    }
    if (payload.type !== "AgentSessionEvent" || !["created", "prompted"].includes(payload.action)) return new Response()
    if (payload.organizationId !== config.organization || payload.oauthClientId !== config.client) {
      return new Response(null, { status: 403 })
    }
    const thread = payload.agentSession?.id
    const activity = payload.agentActivity
    const action = payload.action === "prompted" && activity?.signal === "stop" ? "stop" : payload.action
    const issue = payload.agentSession?.issue
    const text = action === "created" ? payload.promptContext ?? [issue?.title, issue?.description].filter(Boolean).join("\n\n")
      : activity?.content?.body ?? activity?.body ?? ""
    if (!thread || typeof thread !== "string" || (action !== "created" && typeof activity?.id !== "string")
      || typeof text !== "string" || (action !== "stop" && !text.trim())) return new Response(null, { status: 400 })

    // Both keys are from the signed body and survive redelivery with new transport headers.
    const key = action === "created" ? `created:${thread}` : `activity:${activity.id}`
    accept({ key, thread, action, text, title: `Linear: ${issue?.identifier ?? thread} ${issue?.title ?? ""}`.trim() })
    return new Response(null, { status: 200 })
  }
}
