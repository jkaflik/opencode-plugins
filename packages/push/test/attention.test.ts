import { afterEach, expect, test } from "bun:test"
import { watchAttention, type Notice, type OpenCodeEvent, type Session } from "../src/attention"

const sessions = new Map<string, Session>()
let notices: Notice[] = []
let attention: ReturnType<typeof watchAttention>
const start = () => {
  sessions.clear()
  notices = []
  attention = watchAttention({
    session: async id => structuredClone(sessions.get(id)),
    notify: notice => notices.push(notice),
    readyDelay: 10,
    waitingDelay: 20,
  })
}
afterEach(() => attention.stop())

const event = (type: string, data: object) => attention.handle({ type, data } as OpenCodeEvent)
const pause = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms))
let clock = 1000
const begin = (id: string, parentID?: string) => {
  const known = sessions.get(id)
  sessions.set(id, { id, parentID, title: `Rozmowa ${id}`, time: { ...known?.time } })
  event("session.execution.started", { sessionID: id })
}
const end = (id: string, type = "succeeded") => {
  sessions.get(id)!.time.idle = ++clock
  event(`session.execution.${type}`, { sessionID: id })
}

test("tells once about an answer nobody saw", async () => {
  start()
  begin("a")
  event("session.text.ended", { sessionID: "a", text: "Sprawdzam…" })
  event("session.text.ended", { sessionID: "a", text: "Gotowe." })
  end("a")
  expect(notices).toEqual([])
  await pause()
  expect(notices).toEqual([{ sessionID: "a", kind: "ready", title: "Rozmowa a", text: "Gotowe." }])
  expect(attention.count()).toBe(1)
  event("session.viewed", { sessionID: "a", idle: clock })
  expect(attention.count()).toBe(0)

  begin("a")
  end("a", "failed")
  await pause()
  expect(notices.map(notice => notice.kind)).toEqual(["ready", "failed"])
})

test("stays quiet when the person saw it, stopped it or went on", async () => {
  start()
  begin("seen")
  end("seen")
  sessions.get("seen")!.time.viewed = clock
  begin("stopped")
  end("stopped", "interrupted")
  begin("archived")
  end("archived")
  sessions.get("archived")!.time.archived = clock
  begin("again")
  end("again")
  begin("again")
  begin("summarised")
  event("session.compaction.started", { sessionID: "summarised", reason: "manual" })
  end("summarised")
  begin("deleted")
  end("deleted")
  sessions.delete("deleted")
  await pause()
  expect(notices).toEqual([])
})

test("waits for the parts of the work in the background", async () => {
  start()
  begin("a")
  begin("part", "a")
  end("a")
  await pause()
  expect(notices).toEqual([])
  end("part")
  await pause()
  expect(notices).toEqual([])
  begin("a")
  end("a")
  await pause()
  expect(notices.map(notice => notice.sessionID)).toEqual(["a"])
})

test("tells about a question that waits, also one from a part of the work", async () => {
  start()
  begin("a")
  begin("part", "a")
  event("permission.asked", { id: "p1", sessionID: "part" })
  event("form.created", { form: { id: "f1", sessionID: "a" } })
  await pause()
  expect(notices).toEqual([{ sessionID: "a", kind: "waiting", title: "Rozmowa a" }])
  event("permission.replied", { requestID: "p1", sessionID: "part", reply: "once" })
  event("form.replied", { id: "f1", sessionID: "a" })
  expect(attention.count()).toBe(0)
  event("form.created", { form: { id: "f2", sessionID: "a" } })
  await pause()
  expect(notices).toHaveLength(2)
})

test("doesn't tell about a question that was answered at once or is on the screen", async () => {
  start()
  begin("a")
  event("permission.asked", { id: "p1", sessionID: "a" })
  event("permission.replied", { requestID: "p1", sessionID: "a", reply: "once" })
  event("form.created", { form: { id: "f1", sessionID: "a" } })
  attention.seen("f1")
  await pause()
  expect(notices).toEqual([])
})
