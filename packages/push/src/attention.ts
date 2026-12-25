import type { Plugin } from "@opencode/plugin"

export type OpenCodeEvent =
  ReturnType<Plugin.Context["event"]["subscribe"]> extends AsyncIterable<infer Event> ? Event : never

/** Something the person should know about. `text` is the end of the answer, in Markdown. */
export type Notice = {
  sessionID: string
  kind: "ready" | "failed" | "waiting"
  title?: string
  text?: string
}

export type Session = {
  id: string
  parentID?: string
  title?: string
  time: { idle?: number; viewed?: number; archived?: number }
}

type Options = {
  session: (sessionID: string) => Promise<Session | undefined>
  notify: (notice: Notice) => void
  /** Time an open app has to say that the person already sees it. */
  readyDelay?: number
  /** Longer, because the person may be reading the question, or something may answer it by itself. */
  waitingDelay?: number
}

type Request = { sessionID: string; seen: boolean; told?: string }

/** Follows OpenCode's events and says when a conversation ended or stopped to ask, unless the person saw it. */
export function watchAttention({ session, notify, readyDelay = 3_000, waitingDelay = 6_000 }: Options) {
  const running = new Set<string>()
  const answers = new Map<string, string>()
  /** Conversations that the person asked to summarise, which isn't an answer. */
  const summarised = new Set<string>()
  const requests = new Map<string, Request>()
  /** The end of each conversation that was last told about. */
  const told = new Map<string, number>()
  /** Conversations with a notification the person hasn't followed yet. */
  const open = new Set<string>()
  const timers = new Set<ReturnType<typeof setTimeout>>()

  const later = (delay: number, check: () => Promise<void>) => {
    const timer = setTimeout(() => {
      timers.delete(timer)
      check().catch(error => console.error("push:", error))
    }, delay)
    timers.add(timer)
  }

  /** The conversation a part of the work belongs to. */
  const conversationOf = async (sessionID: string) => {
    let info = await session(sessionID)
    while (info?.parentID) info = await session(info.parentID)
    return info
  }

  const say = (notice: Notice) => {
    open.add(notice.sessionID)
    notify(notice)
  }

  const ended = async (sessionID: string, kind: "ready" | "failed", text?: string) => {
    if (running.has(sessionID)) return
    const info = await session(sessionID)
    if (!info || info.parentID || info.time.archived) return
    const idle = info.time.idle ?? 0
    if (idle <= (info.time.viewed ?? 0) || told.get(sessionID) === idle) return
    // A part of the work still runs in the background, and its report starts the conversation again.
    for (const id of running) if ((await conversationOf(id))?.id === sessionID) return
    told.set(sessionID, idle)
    say({ sessionID, kind, title: info.title, text })
  }

  const asks = async (requestID: string) => {
    const request = requests.get(requestID)
    if (!request || request.seen) return
    const info = await conversationOf(request.sessionID)
    if (!info || !requests.has(requestID)) return
    // Several questions at once are one reason to come back.
    if ([...requests.values()].some(other => other.told === info.id)) return
    request.told = info.id
    say({ sessionID: info.id, kind: "waiting", title: info.title })
  }

  const asked = (requestID: string, sessionID: string) => {
    requests.set(requestID, { sessionID, seen: false })
    later(waitingDelay, () => asks(requestID))
  }

  const answered = (requestID: string) => {
    const conversation = requests.get(requestID)?.told
    if (conversation) open.delete(conversation)
    requests.delete(requestID)
  }

  return {
    handle(event: OpenCodeEvent) {
      switch (event.type) {
        case "session.execution.started":
          running.add(event.data.sessionID)
          answers.delete(event.data.sessionID)
          summarised.delete(event.data.sessionID)
          break
        case "session.text.ended":
          answers.set(event.data.sessionID, event.data.text)
          break
        case "session.compaction.started":
          if (event.data.reason === "manual") summarised.add(event.data.sessionID)
          break
        case "session.execution.succeeded":
        case "session.execution.failed": {
          const { sessionID } = event.data
          const kind = event.type === "session.execution.failed" ? "failed" : "ready"
          const text = answers.get(sessionID)
          running.delete(sessionID)
          answers.delete(sessionID)
          if (summarised.delete(sessionID) && kind === "ready" && !text) break
          later(readyDelay, () => ended(sessionID, kind, text))
          break
        }
        case "session.execution.interrupted":
          // The person stopped it, or the instance is about to go away and continues later.
          running.delete(event.data.sessionID)
          answers.delete(event.data.sessionID)
          break
        case "session.viewed":
          open.delete(event.data.sessionID)
          break
        case "session.deleted":
          for (const known of [running, answers, summarised, told, open]) known.delete(event.data.sessionID)
          break
        case "permission.asked":
          asked(event.data.id, event.data.sessionID)
          break
        case "permission.replied":
          answered(event.data.requestID)
          break
        case "form.created":
          asked(event.data.form.id, event.data.form.sessionID)
          break
        case "form.replied":
        case "form.cancelled":
          answered(event.data.id)
      }
    },
    seen(requestID: string) {
      const request = requests.get(requestID)
      if (request) request.seen = true
    },
    /** How many conversations wait for the person, for the number on the app's icon. */
    count: () => open.size,
    stop() {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}

export type Attention = ReturnType<typeof watchAttention>
