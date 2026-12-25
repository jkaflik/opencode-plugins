import { setTimeout as wait } from "node:timers/promises"
import { Plugin } from "@opencode/plugin"
import { watchAttention, type Attention } from "./attention"
import { openDevices, type Device } from "./devices"
import { Push } from "./rpc"

const types = [
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.text.ended",
  "session.compaction.started",
  "session.viewed",
  "session.deleted",
  "permission.asked",
  "permission.replied",
  "form.created",
  "form.replied",
  "form.cancelled",
] as const

function createMember(ctx: Plugin.Context) {
  const env = process.env.PUSH_SUBJECT?.trim()
  const devices = openDevices(ctx.storage, {
    subject: String(ctx.options.subject ?? (env || "https://github.com/jkaflik/opencode-plugins")),
    key: process.env.PUSH_VAPID_KEY?.trim() || undefined,
  })
  const controller = new AbortController()
  const { signal } = controller
  let attention: Attention | undefined

  const follow = async () => {
    while (!signal.aborted) {
      // Events missed between two streams never come again, so what it knew is out of date as well.
      const current = watchAttention({
        session: sessionID => ctx.session.get({ sessionID }).catch(() => undefined),
        notify: notice => void devices.tell(notice, current.count()).catch(error => console.error("push:", error)),
      })
      attention = current
      try {
        for await (const event of ctx.event.subscribe({ types, signal })) current.handle(event)
      } catch (error) {
        if (!signal.aborted) console.error("push: lost the events:", error)
      }
      current.stop()
      await wait(1_000, undefined, { signal }).catch(() => {})
    }
  }

  return {
    devices,
    seen: (requestID: string) => attention?.seen(requestID),
    start: () => void follow(),
    stop: () => controller.abort(),
  }
}

/**
 * OpenCode loads plugins once per folder it works in, and all of them hear every event. Only the first one
 * works, so each notification goes out once, and the next takes over when OpenCode closes its folder.
 */
const slot = Symbol.for("opencode-push")
const shared = globalThis as { [slot]?: ReturnType<typeof createMember>[] }

export default Plugin.define({
  id: "push",
  async setup(ctx) {
    const members = (shared[slot] ??= [])
    const member = createMember(ctx)
    members.push(member)
    if (members[0] === member) member.start()

    const first = () => members[0] ?? member
    await ctx.rpc.register(Push, {
      key: async () => ({ publicKey: await first().devices.publicKey() }),
      subscribe: async input => {
        await first().devices.add(input as Device)
        return {}
      },
      unsubscribe: async input => {
        await first().devices.remove((input as { endpoint: string }).endpoint)
        return {}
      },
      test: async input => ({ result: await first().devices.test((input as { endpoint: string }).endpoint) }),
      seen: async input => {
        first().seen((input as { requestID: string }).requestID)
        return {}
      },
    })

    return () => {
      const wasFirst = members[0] === member
      members.splice(members.indexOf(member), 1)
      member.stop()
      if (wasFirst) members[0]?.start()
    }
  },
})
