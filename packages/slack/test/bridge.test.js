import { afterEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { createBridge } from "../src/bridge.js"
import { openStore } from "../src/store.js"
import { validate, initial } from "../src/settings.js"
import { formPage, readPage } from "../src/forms.js"

const cleanup = []
afterEach(() => { while (cleanup.length) cleanup.pop()() })
const ts = "1760000000.000001"

function fixture({ onCall, content, download, upload } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "slack-thread-"))
  const store = openStore(dir)
  const controller = new AbortController()
  cleanup.push(() => { controller.abort(); store.close(); rmSync(dir, { recursive: true }) })
  const calls = [], feedback = [], prompts = [], sessions = new Map(), decisions = [], replies = [], cancelled = []
  const channel = { id: "C1", is_channel: true, is_member: true, is_ext_shared: false }
  const form = { id: "form1", title: "Which folder?", fields: [{ key: "path", type: "string", required: true }] }
  const client = {
    session: {
      get: async ({ sessionID }) => {
        if (!sessions.has(sessionID)) throw { _tag: "SessionNotFoundError" }
        return sessions.get(sessionID)
      },
      create: async input => {
        if (sessions.has(input.id)) throw new Error("duplicate session")
        sessions.set(input.id, input)
        return input
      },
      instructions: { entry: { put: async () => {} } },
      prompt: async input => prompts.push(input),
      message: { get: async () => ({ content: content ?? [{ type: "reasoning", text: "private" }, { type: "text", text: "public" }] }) },
      form: { get: async () => ({ ...form, state: { status: "pending" } }), reply: async input => replies.push(input), cancel: async input => cancelled.push(input) },
    },
    permission: { reply: async input => decisions.push(input), get: async () => ({ save: ["foo/*"] }) },
  }
  const config = { enabled: true, users: "U1, U2", channels: "C1", agent: "my-agent", allowAttachmentOnly: true }
  const bridge = createBridge({ store, config, identity: { team: "T1", bot: "UB" }, client, signal: controller.signal,
    download, upload,
    call: async (method, body) => {
      const log = /^(assistant\.|reactions\.)/.test(method) ? feedback : calls
      log.push({ method, body })
      const result = await onCall?.(method, body)
      if (result !== undefined) return result
      if (method === "conversations.info") return { channel }
      if (method === "chat.getPermalink") return { permalink: "https://workspace.slack.com/archives/C1/p1760000001000012" }
      return { ts: "1760000001.000012" }
    } })
  const send = overrides => bridge.incoming({ team_id: "T1",
    event: { type: "app_mention", text: "<@UB> find my project", channel: "C1", ts, user: "U1", ...overrides } })
  const click = (action, changes = {}) => bridge.interactive({ type: "block_actions", actions: [action], user: { id: "U2" },
    team: { id: "T1" }, channel: { id: "C1" }, message: { ts: "1760000001.000012", thread_ts: ts }, ...changes })
  return { bridge, client, config, store, dir, calls, feedback, prompts, sessions, decisions, replies, cancelled, channel, form, send, click }
}

test("overlapping Slack deliveries reuse the same native admission ID; distinct roots are separate", async () => {
  const f = fixture()
  await Promise.all([f.send({}), f.send({ type: "message" })])
  await f.send({ type: "message", thread_ts: ts, ts: "1760000001.000003", text: "continue", user: "U2" })
  await f.send({ ts: "1760000002.000004" })
  expect(f.sessions.size).toBe(2)
  expect(f.prompts[1].id).toBe(f.prompts[0].id)
  expect(f.prompts[2].id).not.toBe(f.prompts[0].id)
  expect(f.prompts[2].sessionID).toBe(f.prompts[0].sessionID)
  const session = f.sessions.get(f.prompts[0].sessionID)
  expect(session.location).toBeUndefined()
  expect(session.agent).toBe("my-agent")
})

test("local session reads a page of a linked thread and reacts to the linked reply", async () => {
  const reply = "1760000002.000004"
  const f = fixture({ onCall(method) {
    if (method === "conversations.replies") return { messages: [{ user: "U1", ts: reply, text: "decision", files: ["omitted"] }], response_metadata: { next_cursor: "more" } }
    if (method === "reactions.add") throw Object.assign(new Error(), { code: "already_reacted" })
  } })
  f.sessions.set("local", {})
  const context = { sessionID: "local", signal: new AbortController().signal }
  const resources = []
  const allow = resource => resources.push(resource)
  const target = `https://example.slack.com/archives/C1/p1760000002000004?thread_ts=${ts}`
  const result = await f.bridge.tool("slack_read_thread", { target, cursor: "previous" }, context, allow)
  expect(f.calls.at(-1)).toEqual({ method: "conversations.replies", body: { channel: "C1", ts, limit: 15, cursor: "previous" } })
  expect(JSON.parse(result.content)).toEqual({ channel: "C1", messages: [{ ts: reply, author: "U1", text: "decision" }], next_cursor: "more" })
  await f.bridge.tool("slack_add_reaction", { target, emoji: ":thumbsup:" }, context, allow)
  expect(f.feedback.at(-1)).toEqual({ method: "reactions.add", body: { channel: "C1", timestamp: reply, name: "thumbsup" } })
  expect(resources).toEqual(["T1/C1", "T1/C1"])
})

test("a child of a Slack session defaults to its thread; a named channel starts a separate post", async () => {
  const f = fixture({ onCall(method, body) {
    if (method === "users.conversations") return body.cursor ? { channels: [{ name: "releases", id: "C2" }] } :
      { channels: [], response_metadata: { next_cursor: "page2" } }
    if (method === "conversations.info" && body.channel === "C2") return { channel: { ...f.channel, id: "C2" } }
  } })
  f.config.channels = "C1, C2"
  await f.send({})
  f.sessions.set("child", { parentID: f.prompts[0].sessionID })
  const context = { sessionID: "child", signal: new AbortController().signal }
  const resources = []
  const allow = resource => resources.push(resource)
  await f.bridge.tool("slack_post_message", { text: "In thread" }, context, allow)
  await f.bridge.tool("slack_post_message", { target: "#releases", text: "Released" }, context, allow)
  const posts = f.calls.filter(c => c.method === "chat.postMessage")
  expect(posts.map(p => [p.body.channel, p.body.thread_ts, p.body.text])).toEqual([["C1", ts, "In thread"], ["C2", undefined, "Released"]])
  expect(resources).toEqual(["T1/C1", "T1/C2"])
  await expect(f.bridge.tool("slack_read_thread", { target: "C2", timestamp: ts }, context, allow)).rejects.toThrow("cannot access")
  f.config.users = "U2"
  await expect(f.bridge.tool("slack_post_message", { target: "C2", text: "Denied" }, context, allow)).rejects.toThrow("no longer authorized")
  expect(resources).toHaveLength(2)
})

test("tools enforce the allowlist, permission decision, bot membership, and cancellation before posting", async () => {
  const f = fixture()
  f.sessions.set("local", {})
  const controller = new AbortController()
  const context = { sessionID: "local", signal: controller.signal }
  const post = (target, authorize = () => {}) => f.bridge.tool("slack_post_message", { target, text: "Test" }, context, authorize)
  await expect(post(undefined)).rejects.toThrow("local session")
  await expect(post("C2")).rejects.toThrow("cannot access")
  await expect(post("C1", () => { throw new Error("Permission denied") })).rejects.toThrow("Permission denied")
  expect(f.calls).toBeEmpty()
  f.channel.is_member = false
  await expect(post("C1")).rejects.toThrow("bot has joined")
  f.channel.is_member = true
  f.channel.is_ext_shared = true
  await expect(post("C1")).rejects.toThrow("internal")
  f.channel.is_ext_shared = false
  await expect(post("C1", () => controller.abort())).rejects.toThrow()
  expect(f.calls.map(c => c.method)).toEqual(["conversations.info", "conversations.info"])
})

async function beginRun(f, age = 10000) {
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  await f.bridge.event({ type: "session.execution.started", id: "run1", created: Date.now() - age, data: { sessionID } })
  return sessionID
}

const finalReply = (f, sessionID) => f.bridge.event({ type: "session.step.ended",
  data: { sessionID, assistantMessageID: "final", finish: "stop" } })

test("quick replies suppress pending notes; ordinary tools and reasoning never become notes", async () => {
  const f = fixture()
  const sessionID = await beginRun(f, 0)
  await f.bridge.note(sessionID, "Checking checkout latency.")
  await f.bridge.event({ type: "session.tool.progress", data: { sessionID, metadata: { text: "ordinary tool output" } } })
  await f.bridge.event({ type: "session.reasoning.delta", data: { sessionID, delta: "private" } })
  await expect(async () => f.bridge.note("unbound", "wrong thread")).toThrow()
  await expect(async () => f.bridge.note(sessionID, "step 1\nstep 2")).toThrow()
  expect(f.calls).toBeEmpty()
  await finalReply(f, sessionID)
  expect(f.calls.map(c => [c.method, c.body.text])).toEqual([["chat.postMessage", "public"]])
  expect(f.store.progress(sessionID)).toBeNull()
})

test("updates coalesce into one thread reply; the first final page replaces it and the rest are posted normally", async () => {
  const first = Promise.withResolvers(), second = Promise.withResolvers()
  const f = fixture({ content: [{ type: "text", text: "a".repeat(4500) }], onCall(method, body) {
    if (method === "chat.postMessage") first.resolve()
    if (method === "chat.update" && body.text === "Found a delay in confirmation.") second.resolve()
  } })
  const sessionID = await beginRun(f)
  await f.bridge.note(sessionID, "Measuring checkout.")
  await first.promise
  await f.bridge.note(sessionID, "Checking the confirmation.")
  await f.bridge.note(sessionID, "Found a delay in confirmation.")
  await second.promise
  await finalReply(f, sessionID)
  await f.bridge.event({ type: "session.execution.succeeded", data: { sessionID } })
  expect(f.calls.map(c => c.method)).toEqual(["chat.postMessage", "chat.update", "chat.update", "chat.postMessage"])
  expect(f.calls[0].body.blocks[0].type).toBe("context")
  expect(f.calls[0].body.thread_ts).toBe(ts)
  expect(f.calls[1].body.ts).toBe(f.calls[2].body.ts)
  expect(f.calls[2].body.blocks[0].type).toBe("markdown")
  expect(f.calls[2].body.text + f.calls[3].body.text).toBe("a".repeat(4500))
  expect(f.calls[3].body.thread_ts).toBe(ts)
})

test("a terminal event arriving while the first note is posting edits that note, even on failure or interruption", async () => {
  for (const reason of ["failed", "interrupted", "succeeded"]) {
    const posting = Promise.withResolvers(), release = Promise.withResolvers()
    const f = fixture({ async onCall(method) {
      if (method === "chat.postMessage") { posting.resolve(); await release.promise }
    } })
    const sessionID = await beginRun(f)
    await f.bridge.note(sessionID, "Checking the payment.")
    await posting.promise
    const done = f.bridge.event({ type: `session.execution.${reason}`, data: { sessionID } })
    release.resolve()
    await done
    expect(f.calls.map(c => c.method)).toEqual(["chat.postMessage", "chat.update"])
    expect(f.calls[1].body.blocks).toEqual([])
    expect(f.store.progress(sessionID)).toBeNull()
  }
})

test("a rejected final layout retries on the existing note; a deleted note falls back to a normal final reply", async () => {
  for (const code of ["invalid_blocks", "message_not_found"]) {
    const posted = Promise.withResolvers()
    let rejectOnce = true
    const f = fixture({ onCall(method) {
      if (method === "chat.postMessage") posted.resolve()
      if (method === "chat.update" && rejectOnce) { rejectOnce = false; throw Object.assign(new Error(), { code }) }
    } })
    const sessionID = await beginRun(f)
    await f.bridge.note(sessionID, "Inspecting the configuration.")
    await posted.promise
    await finalReply(f, sessionID)
    expect(f.calls.map(c => c.method)).toEqual(["chat.postMessage", "chat.update", code === "invalid_blocks" ? "chat.update" : "chat.postMessage"])
    expect(f.calls[2].body.text).toBe("public")
    if (code === "invalid_blocks") expect(f.calls[2].body.blocks).toEqual([])
    expect(f.store.progress(sessionID)).toBeNull()
  }
})

test("strangers, bots, other channels and replies to unrelated threads never start sessions", async () => {
  const f = fixture()
  for (const input of [{ user: "U3" }, { channel: "C2" }, { channel: "D1" }, { bot_id: "B1" }, { subtype: "message_changed" },
    { type: "message", thread_ts: ts, text: "unrelated" }]) await f.send(input)
  expect(f.prompts).toHaveLength(0)
})

test("permission in a child session routes to the root and buttons check current user, channel and card", async () => {
  const f = fixture()
  await f.send({})
  f.sessions.set("child", { parentID: f.prompts[0].sessionID })
  await f.bridge.event({ type: "permission.asked", data: { sessionID: "child", id: "p1", action: "edit", resources: ["/src/app"] } })
  const { body } = f.calls[0]
  expect(body.thread_ts).toBe(ts)
  const allow = body.blocks.at(-1).elements[0]
  await f.click(allow, { user: { id: "U3" } })
  await f.click(allow, { channel: { id: "C2" } })
  await f.click(allow, { message: { ts: "wrong", thread_ts: ts } })
  expect(f.decisions).toEqual([])
  await f.click(allow)
  expect(f.decisions).toEqual([{ sessionID: "child", requestID: "p1", decision: "once" }])
  await f.bridge.event({ type: "permission.replied", data: { sessionID: "child", requestID: "p1", reply: "once" } })
  await f.click(allow)
  expect(f.decisions).toHaveLength(1)
})

test("Slack modal replies use the server's stored request and do not become conversation prompts", async () => {
  const f = fixture()
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  await f.bridge.event({ type: "form.created", data: { form: { ...f.form, sessionID } } })
  const action = f.calls[0].body.blocks.at(-1).elements[0]
  await f.click(action, { trigger_id: "trigger" })
  const view = f.calls[1].body.view
  view.state = { values: { "0": { answer: { value: "/project" } } } }
  const submit = user => f.bridge.interactive({ type: "view_submission", team: { id: "T1" }, user: { id: user }, view })
  await submit("U3")
  expect(f.replies).toHaveLength(0)
  await submit("U1") // allowed, but not the member who opened the modal
  expect(f.replies).toHaveLength(0)
  await submit("U2")
  expect(f.replies).toEqual([{ sessionID, formID: f.form.id, answer: { path: "/project" } }])
  expect(f.prompts).toHaveLength(1)
})

test("final text stays in the bound thread; unrelated sessions and reasoning are never forwarded", async () => {
  const f = fixture()
  await f.send({})
  const send = sessionID => f.bridge.event({ type: "session.step.ended", data: { sessionID, assistantMessageID: "m", finish: "stop" } })
  await send("unrelated")
  await send(f.prompts[0].sessionID)
  expect(f.calls).toHaveLength(1)
  expect(f.calls[0].body.text).toBe("public")
  expect(f.calls[0].body.blocks).toEqual([{ type: "markdown", text: "public" }])
  expect(f.calls[0].body.thread_ts).toBe(ts)
})

test("Slack selections return native field types and never guess conditional answers", () => {
  const fields = [{ type: "boolean", key: "ok" }, { type: "multiselect", key: "files", options: [{ label: "A", value: "a" }] }]
  const form = { title: "Review", fields }
  const page = formPage(form, "ticket")
  expect(page.view.blocks[0].element.type).toBe("radio_buttons")
  expect(readPage(page, { 0: { answer: { selected_option: { value: "1" } } },
    1: { answer: { selected_options: [{ value: "0" }] } } }).answer).toEqual({ ok: false, files: ["a"] })
  expect(() => formPage({ ...form, fields: [{ ...fields[0], when: [{}] }] }, "ticket")).toThrow()
})

test("configuration fails closed and never overwrites newer edits or clears saved tokens on blank input", () => {
  const env = { SLACK_APP_TOKEN: "xapp-test", SLACK_BOT_TOKEN: "xoxb-test" }
  expect(() => validate({ ...initial, enabled: true }, initial, env)).toThrow("allowed")
  const saved = validate({ ...initial, enabled: true, users: "U1", appToken: "xapp-first" }, initial, env)
  expect(() => validate(initial, saved, env)).toThrow("Reload")
  expect(validate({ ...saved, appToken: "" }, saved, env).appToken).toBe("xapp-first")
})

async function openShortcut(f, changes = {}) {
  await f.bridge.interactive({ type: "message_action", callback_id: "ask_opencode", user: { id: "U1" },
    team: { id: "T1" }, channel: { id: "C1" }, trigger_id: "trigger", message: { ts: "1760000001.000007",
      thread_ts: ts, text: "Checkout took 12 seconds", user: "U3" }, ...changes })
  return f.calls.at(-1).body.view
}

function shortcutSubmission(view, choice = "plan", text = "") {
  return { type: "view_submission", team: { id: "T1" }, user: { id: "U1" }, view: { ...view, id: "V1",
    state: { values: { task: { choice: { selected_option: { value: choice } } }, details: { text: { value: text } } } } } }
}

test("message shortcut shows the selected quote, validates in the modal, and repeated submits create one task in the original thread", async () => {
  const f = fixture()
  const view = await openShortcut(f)
  expect(f.calls[0].method).toBe("views.open")
  expect(JSON.stringify(view.blocks)).toContain("Checkout took 12 seconds")
  expect(f.prompts).toBeEmpty()
  const acks = []
  await f.bridge.interactive(shortcutSubmission(view, "custom"), reply => acks.push(reply))
  expect(acks[0].response_action).toBe("errors")
  const submit = () => f.bridge.interactive(shortcutSubmission(view, "custom", "Why is checkout slow?"), reply => acks.push(reply))
  await Promise.all([submit(), submit()])
  expect(acks.at(-1).response_action).toBe("update")
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].text).toContain("Why is checkout slow?")
  expect(f.prompts[0].text).toContain("> Checkout took 12 seconds")
  expect(f.prompts[0].metadata.slackUser).toBe("U1")
  expect(f.calls.filter(c => c.method === "chat.postMessage").map(c => [c.body.channel, c.body.thread_ts])).toEqual([["C1", ts]])
  expect(f.calls.at(-1).body.view.blocks.at(-1).elements[0].text.text).toBe("Go to thread")
  await f.send({ type: "message", thread_ts: ts, ts: "1760000002.000011", text: "continue" })
  expect(f.prompts[1].sessionID).toBe(f.prompts[0].sessionID)
})

test("shortcut declines other members, revoked owners, unjoined channels, group DMs and Slack Connect", async () => {
  const f = fixture()
  expect((await openShortcut(f, { user: { id: "U3" } })).submit).toBeUndefined()
  const view = await openShortcut(f)
  await f.bridge.interactive({ ...shortcutSubmission(view), user: { id: "U2" } })
  await f.bridge.interactive({ ...shortcutSubmission(view), team: { id: "T2" } })
  expect(f.calls.filter(c => c.method === "conversations.info")).toBeEmpty()
  for (const flags of [{ is_member: false }, { is_ext_shared: true }, { is_mpim: true }]) {
    const snapshot = { ...f.channel }
    Object.assign(f.channel, flags)
    await f.bridge.interactive(shortcutSubmission(await openShortcut(f)))
    Object.assign(f.channel, snapshot, { is_mpim: false })
  }
  expect(f.prompts).toBeEmpty()
  expect(f.calls.filter(c => c.method === "chat.postMessage")).toBeEmpty()
  await f.send({ user: "U2" })
  f.config.users = "U1"
  await f.bridge.interactive(shortcutSubmission(view))
  expect(f.prompts).toHaveLength(1)
})

test("a one-click answer delivers a typed value; resolved and dismissed cards lose their buttons", async () => {
  const f = fixture()
  f.form.fields = [{ type: "boolean", key: "proceed", required: true }]
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  const ask = () => f.bridge.event({ type: "form.created", data: { form: { ...f.form, sessionID } } })
  await ask()
  const buttons = f.calls[0].body.blocks.at(-1).elements
  await f.click(buttons[1])
  expect(f.replies).toEqual([{ sessionID, formID: "form1", answer: { proceed: false } }])
  await f.bridge.event({ type: "form.replied", data: { sessionID, id: "form1" } })
  expect(f.calls.at(-1).method).toBe("chat.update")
  expect(f.calls.at(-1).body.blocks.some(b => b.type === "actions")).toBe(false)
  f.form.id = "form2"
  await ask()
  await f.click(f.calls.at(-1).body.blocks.at(-1).elements.at(-1))
  expect(f.cancelled).toEqual([{ sessionID, formID: "form2" }])
})

test("conditional modal validates on submit, advances only once and keeps earlier typed answers", async () => {
  const f = fixture()
  f.form.fields = [{ type: "integer", key: "count", minimum: 1, required: true },
    { type: "string", key: "detail", required: true, when: [{ key: "count", op: "eq", value: 2 }] }]
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  await f.bridge.event({ type: "form.created", data: { form: { ...f.form, sessionID } } })
  await f.click(f.calls[0].body.blocks.at(-1).elements[0], { trigger_id: "trigger" })
  const firstView = f.calls[1].body.view
  const submit = async (view, values) => {
    const acks = []
    await f.bridge.interactive({ type: "view_submission", team: { id: "T1" }, user: { id: "U2" },
      view: { ...view, state: { values } } }, reply => acks.push(reply))
    return acks[0]
  }
  expect((await submit(firstView, { 0: { answer: { value: "bad" } } })).response_action).toBe("errors")
  const next = await submit(firstView, { 0: { answer: { value: "2" } } })
  expect(next.response_action).toBe("update")
  expect(next.view.blocks[0].block_id).toBe("1")
  await submit(firstView, { 0: { answer: { value: "3" } } })
  expect(f.replies).toBeEmpty()
  await submit(next.view, { 1: { answer: { value: "two items" } } })
  expect(f.replies[0].answer).toEqual({ count: 2, detail: "two items" })
})

test("completion marks only delivered prompts and leaves later queued messages pending", async () => {
  const f = fixture()
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  await f.bridge.event({ type: "session.inbox.delivered", data: { sessionID, inboxID: f.prompts[0].id } })
  const later = "1760000003.000004"
  await f.send({ thread_ts: ts, ts: later, text: "queued" })
  await f.bridge.event({ type: "session.execution.succeeded", data: { sessionID } })
  await new Promise(resolve => setImmediate(resolve))
  expect(f.feedback.filter(c => c.body.name === "white_check_mark").map(c => c.body.timestamp)).toEqual([ts])
  expect(f.store.receiptTs(sessionID, f.prompts[1].id)).toBe(later)
})

test("replies to a channel post started by slack_post_message open a session with opening context without @mention", async () => {
  const postTs = "1760000010.000001"
  const f = fixture({ onCall(method) {
    if (method === "chat.postMessage") return { ts: postTs }
  } })
  f.sessions.set("local", {})
  const context = { sessionID: "local", signal: new AbortController().signal }
  await f.bridge.tool("slack_post_message", { target: "C1", text: "Deploy finished.\nShould I run smoke tests?" }, context, () => {})
  // Strangers still cannot start a session on the bot's post.
  await f.send({ type: "message", thread_ts: postTs, ts: "1760000011.000002", text: "yes", user: "U3" })
  expect(f.prompts).toBeEmpty()
  // Allowed member replies without @mention (even without parent_user_id).
  await f.send({ type: "message", thread_ts: postTs, ts: "1760000012.000003", text: "yes, run them", user: "U1" })
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].text).toContain("yes, run them")
  expect(f.prompts[0].text).toContain("> Deploy finished.\n> Should I run smoke tests?")
  // Follow-up reply continues the same session without repeating the opening quote.
  await f.send({ type: "message", thread_ts: postTs, ts: "1760000013.000004", text: "and share logs", user: "U2" })
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1].sessionID).toBe(f.prompts[0].sessionID)
  expect(f.prompts[1].text).toBe("and share logs")
  // No extra conversations.replies fetch was needed because the opening post was stored locally.
  expect(f.calls.filter(c => c.method === "conversations.replies")).toBeEmpty()
})

test("replies with parent_user_id matching the bot start a session even for untracked bot posts and ignore human threads", async () => {
  const botRoot = "1760000020.000001"
  const humanRoot = "1760000030.000001"
  const fallbackRoot = "1760000040.000001"
  const f = fixture({ onCall(method, body) {
    if (method === "conversations.replies" && body.ts === botRoot) {
      return { messages: [{ ts: botRoot, user: "UB", text: "Nightly build failed on main." }] }
    }
    if (method === "conversations.replies" && body.ts === fallbackRoot) {
      throw new Error("temporary slack error")
    }
  } })
  // Reply to a human-started thread (even if the bot later posted inside it via slack_post_message) stays ignored.
  f.sessions.set("local", {})
  const context = { sessionID: "local", signal: new AbortController().signal }
  await f.bridge.tool("slack_post_message", { target: "C1", timestamp: humanRoot, text: "FYI" }, context, () => {})
  await f.send({ type: "message", thread_ts: humanRoot, ts: "1760000031.000002", parent_user_id: "U2", text: "thanks", user: "U1" })
  expect(f.prompts).toBeEmpty()
  // Reply to an older untracked bot post starts a session and fetches opening context.
  await f.send({ type: "message", thread_ts: botRoot, ts: "1760000021.000002", parent_user_id: "UB", text: "investigate please", user: "U1" })
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].text).toContain("investigate please")
  expect(f.prompts[0].text).toContain("> Nightly build failed on main.")
  // If conversations.replies fails, the reply is still admitted without blocking.
  await f.send({ type: "message", thread_ts: fallbackRoot, ts: "1760000041.000002", parent_user_id: "UB", text: "status?", user: "U1" })
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1].text).toBe("status?")
})

test("direct messages start sessions without @mention for allowed users and ignore strangers, group DMs, and restricted channels", async () => {
  const f = fixture()
  f.config.channels = ""
  const dm1 = "1760000050.000001"
  const dm2 = "1760000052.000003"
  // Top-level DM without @mention starts a session.
  await f.send({ type: "message", channel: "D1", channel_type: "im", ts: dm1, text: "check deployment status", user: "U1" })
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].text).toBe("check deployment status")
  // Follow-up in the same DM thread continues the same session.
  await f.send({ type: "message", channel: "D1", channel_type: "im", thread_ts: dm1, ts: "1760000051.000002", text: "and logs", user: "U1" })
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[1].sessionID).toBe(f.prompts[0].sessionID)
  // A new top-level DM message starts a separate session.
  await f.send({ type: "message", channel: "D1", channel_type: "im", ts: dm2, text: "new task", user: "U1" })
  expect(f.prompts).toHaveLength(3)
  expect(f.prompts[2].sessionID).not.toBe(f.prompts[0].sessionID)
  // Strangers, group DMs (mpim), external shared DMs, and DMs outside an explicit channel allowlist are ignored.
  await f.send({ type: "message", channel: "D3", channel_type: "im", ts: "1760000053.000004", text: "hi", user: "U3" })
  await f.send({ type: "message", channel: "G9", channel_type: "mpim", ts: "1760000054.000005", text: "<@UB> hi", user: "U1" })
  await f.bridge.incoming({ team_id: "T1", is_ext_shared_channel: true,
    event: { type: "message", channel: "D1", channel_type: "im", ts: "1760000055.000006", text: "hi", user: "U1" } })
  f.config.channels = "C1"
  await f.send({ type: "message", channel: "D1", channel_type: "im", ts: "1760000056.000007", text: "blocked", user: "U1" })
  expect(f.prompts).toHaveLength(3)
  // Explicitly listing a DM ID in channels validates and allows that DM.
  const env = { SLACK_APP_TOKEN: "xapp-test", SLACK_BOT_TOKEN: "xoxb-test" }
  expect(validate({ ...initial, enabled: true, users: "U1", channels: "C1, D1" }, initial, env).channels).toBe("C1, D1")
  f.config.channels = "C1, D1"
  await f.send({ type: "message", channel: "D1", channel_type: "im", ts: "1760000057.000008", text: "allowed", user: "U1" })
  expect(f.prompts).toHaveLength(4)
})

test("Slack tools support allowed 1:1 DMs and reject DMs with disallowed, deleted, or external users", async () => {
  const dmInfos = {
    D1: { id: "D1", is_im: true, user: "U1", is_archived: false, is_user_deleted: false },
    D3: { id: "D3", is_im: true, user: "U3", is_archived: false, is_user_deleted: false },
    D4: { id: "D4", is_im: true, user: "U1", is_archived: false, is_ext_shared: true },
    D5: { id: "D5", is_im: true, user: "U1", is_archived: false, is_user_deleted: true },
  }
  const f = fixture({ onCall(method, body) {
    if (method === "conversations.info" && dmInfos[body.channel]) return { channel: dmInfos[body.channel] }
    if (method === "conversations.replies") return { messages: [{ ts: "1760000060.000001", user: "U1", text: "ping" }] }
  } })
  f.config.channels = ""
  f.sessions.set("local", {})
  const context = { sessionID: "local", signal: new AbortController().signal }
  const dmLink = "https://example.slack.com/archives/D1/p1760000060000001"
  const read = await f.bridge.tool("slack_read_thread", { target: dmLink }, context, () => {})
  expect(JSON.parse(read.content).channel).toBe("D1")
  await f.bridge.tool("slack_post_message", { target: "D1", text: "hello in DM" }, context, () => {})
  expect(f.calls.at(-1)).toMatchObject({ method: "chat.postMessage", body: { channel: "D1", text: "hello in DM" } })
  for (const denied of ["D3", "D4", "D5"]) {
    await expect(f.bridge.tool("slack_post_message", { target: denied, text: "nope" }, context, () => {})).rejects.toThrow("allowed DM")
  }
})

test("incoming Slack files and attachment-only messages pass inline files to OpenCode and respect allowAttachmentOnly", async () => {
  const downloads = []
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const f = fixture({
    download: async url => {
      downloads.push(url)
      if (url.endsWith("/fail.png")) throw new Error("download error")
      return { bytes: pngBytes, mime: "image/png" }
    },
  })
  const fileObj = { id: "F1", name: "screen.png", mimetype: "image/png", size: pngBytes.length, url_private_download: "https://files.slack.com/files-pri/T1/screen.png" }

  // Overlapping app_mention + message.channels for the same message downloads once and forwards inline file.
  await Promise.all([
    f.send({ text: "<@UB> inspect this", files: [fileObj] }),
    f.send({ type: "message", text: "<@UB> inspect this", files: [fileObj] }),
  ])
  expect(downloads).toEqual(["https://files.slack.com/files-pri/T1/screen.png"])
  expect(f.prompts[0].files).toEqual([{
    uri: `data:image/png;base64,${pngBytes.toString("base64")}`,
    source: { type: "inline" },
    name: "screen.png",
  }])
  expect(f.prompts[1].files).toEqual(f.prompts[0].files)

  // Attachment-only message in thread (file_share subtype) is admitted when allowAttachmentOnly is true (default).
  const shot2 = { id: "F2", name: "only.png", mimetype: "image/png", size: pngBytes.length, url_private_download: "https://files.slack.com/files-pri/T1/only.png" }
  await f.send({ type: "message", subtype: "file_share", thread_ts: ts, ts: "1760000001.000009", text: "", files: [shot2] })
  expect(f.prompts).toHaveLength(3)
  expect(f.prompts[2].text).toBe("User attached file(s) from Slack.")
  expect(f.prompts[2].files).toHaveLength(1)

  // Top-level channel message with attachment-only and no @mention is still ignored.
  await f.send({ type: "message", subtype: "file_share", ts: "1760000002.000009", text: "", files: [shot2] })
  expect(f.prompts).toHaveLength(3)

  // Oversized, unavailable, and failed attachments produce notes without dropping the message.
  await f.send({
    thread_ts: ts, ts: "1760000003.000009", text: "check these",
    files: [
      { id: "F3", name: "huge.bin", mimetype: "application/octet-stream", size: 25 * 1024 * 1024, url_private_download: "https://files.slack.com/files-pri/T1/huge.bin" },
      { id: "F4", name: "deleted.png", mode: "tombstone" },
      { id: "F5", name: "fail.png", mimetype: "image/png", size: 10, url_private_download: "https://files.slack.com/files-pri/T1/fail.png" },
    ],
  })
  expect(f.prompts).toHaveLength(4)
  expect(f.prompts[3].files).toBeUndefined()
  expect(f.prompts[3].text).toContain("huge.bin")
  expect(f.prompts[3].text).toContain("deleted.png")
  expect(f.prompts[3].text).toContain("fail.png")

  // When allowAttachmentOnly is false, attachment-only messages (including DMs and @mentions) are ignored.
  f.config.allowAttachmentOnly = false
  f.config.channels = ""
  await f.send({ type: "message", channel: "D1", channel_type: "im", ts: "1760000004.000009", text: "", files: [shot2] })
  await f.send({ ts: "1760000005.000009", text: "<@UB>", files: [shot2] })
  expect(f.prompts).toHaveLength(4)
})

test("slack_read_thread downloads image and text attachments and skips unsupported binary previews", async () => {
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const logBytes = Buffer.from("ERROR timeout on checkout\n")
  const zipBytes = Buffer.from([80, 75, 3, 4])
  const f = fixture({
    onCall(method) {
      if (method === "conversations.replies") {
        return {
          messages: [{
            user: "U1", ts, text: "see attached",
            files: [
              { id: "F1", name: "screen.png", mimetype: "image/png", size: pngBytes.length, url_private_download: "https://files.slack.com/files-pri/T1/screen.png" },
              { id: "F2", name: "app.log", mimetype: "text/plain", size: logBytes.length, url_private_download: "https://files.slack.com/files-pri/T1/app.log" },
              { id: "F3", name: "bundle.zip", mimetype: "application/zip", size: zipBytes.length, url_private_download: "https://files.slack.com/files-pri/T1/bundle.zip" },
            ],
          }],
        }
      }
    },
    download: async url => {
      if (url.endsWith("screen.png")) return { bytes: pngBytes, mime: "image/png" }
      if (url.endsWith("app.log")) return { bytes: logBytes, mime: "text/plain" }
      return { bytes: zipBytes, mime: "application/zip" }
    },
  })
  f.sessions.set("local", {})
  const result = await f.bridge.tool("slack_read_thread", { target: "C1", timestamp: ts }, { sessionID: "local", signal: new AbortController().signal }, () => {})
  expect(Array.isArray(result.content)).toBe(true)
  expect(result.content[0].type).toBe("text")
  const parsed = JSON.parse(result.content[0].text)
  expect(parsed.messages[0].files).toEqual([
    { id: "F1", name: "screen.png", mimetype: "image/png", size: pngBytes.length, status: "attached" },
    { id: "F2", name: "app.log", mimetype: "text/plain", size: logBytes.length, status: "attached" },
    { id: "F3", name: "bundle.zip", mimetype: "application/zip", size: zipBytes.length, status: "skipped", reason: "unsupported preview format (application/zip)" },
  ])
  expect(result.content[1]).toEqual({
    type: "file",
    uri: `data:image/png;base64,${pngBytes.toString("base64")}`,
    mime: "image/png",
    name: "screen.png",
  })
  expect(result.content[2]).toEqual({
    type: "text",
    text: "--- Attachment: app.log (text/plain) ---\nERROR timeout on checkout\n",
  })
})

test("slack_post_message uploads local files, checks file read permissions, and tracks new bot threads", async () => {
  const uploadedPayloads = []
  const filePostTs = "1760000090.000001"
  const f = fixture({
    onCall(method, body) {
      if (method === "files.getUploadURLExternal") {
        return { upload_url: `https://files.slack.com/upload/v1/${body.filename}`, file_id: `F_${body.filename}` }
      }
      if (method === "files.completeUploadExternal") {
        return { files: [{ id: body.files[0].id, shares: { public: { [body.channel_id]: [{ ts: filePostTs }] } } }] }
      }
    },
    upload: async (url, bytes) => { uploadedPayloads.push({ url, bytes: Buffer.from(bytes) }) },
  })
  const chartPath = join(f.dir, "chart.png")
  const emptyPath = join(f.dir, "empty.txt")
  writeFileSync(chartPath, Buffer.from([137, 80, 78, 71]))
  writeFileSync(emptyPath, Buffer.alloc(0))

  f.sessions.set("local", {})
  const context = { sessionID: "local", signal: new AbortController().signal }
  const fileReads = []

  // Rejects empty message without files, missing files, 0-byte files, and denied read permissions.
  await expect(f.bridge.tool("slack_post_message", { target: "C1" }, context, () => {})).rejects.toThrow("Provide a non-empty")
  await expect(f.bridge.tool("slack_post_message", { target: "C1", files: [join(f.dir, "missing.png")] }, context, () => {})).rejects.toThrow("File not found")
  await expect(f.bridge.tool("slack_post_message", { target: "C1", files: [emptyPath] }, context, () => {})).rejects.toThrow("empty file")
  await expect(f.bridge.tool("slack_post_message", { target: "C1", files: [chartPath] }, context, () => {}, () => { throw new Error("Read denied") })).rejects.toThrow("Read denied")

  // Posting a file to a channel starts a trackable bot thread and supports file-only posts.
  const res = await f.bridge.tool("slack_post_message", { target: "C1", text: "Latest chart", files: [chartPath] }, context, () => {}, p => fileReads.push(p))
  expect(res.content).toContain("Posted 1 file(s) to C1")
  expect(fileReads).toEqual([chartPath])
  expect(uploadedPayloads).toEqual([{ url: "https://files.slack.com/upload/v1/chart.png", bytes: Buffer.from([137, 80, 78, 71]) }])
  const complete = f.calls.find(c => c.method === "files.completeUploadExternal")
  expect(complete.body).toEqual({
    files: [{ id: "F_chart.png", title: "chart.png" }],
    channel_id: "C1",
    initial_comment: "Latest chart",
  })

  // Replies to that bot-started file post continue without @mention.
  await f.send({ type: "message", thread_ts: filePostTs, ts: "1760000091.000002", text: "looks good", user: "U1" })
  expect(f.prompts).toHaveLength(1)
  expect(f.prompts[0].text).toContain("looks good")
  expect(f.prompts[0].text).toContain("> Latest chart")

  // Posting files without text inside an existing thread sets thread_ts and omits initial_comment.
  await f.bridge.tool("slack_post_message", { target: "C1", timestamp: ts, files: [chartPath] }, context, () => {})
  const replyComplete = f.calls.filter(c => c.method === "files.completeUploadExternal").at(-1)
  expect(replyComplete.body).toEqual({
    files: [{ id: "F_chart.png", title: "chart.png" }],
    channel_id: "C1",
    thread_ts: ts,
  })
})

test("allowAttachmentOnly defaults to true, merges onto legacy stored settings, and validates boolean values", () => {
  expect(initial.allowAttachmentOnly).toBe(true)
  const env = { SLACK_APP_TOKEN: "xapp-test", SLACK_BOT_TOKEN: "xoxb-test" }
  expect(() => validate({ ...initial, allowAttachmentOnly: "yes" }, initial, env)).toThrow("boolean")
  const disabled = validate({ ...initial, users: "U1", allowAttachmentOnly: false }, initial, env)
  expect(disabled.allowAttachmentOnly).toBe(false)
  const kept = validate({ users: "U1", channels: "", agent: "", enabled: false, revision: disabled.revision }, disabled, env)
  expect(kept.allowAttachmentOnly).toBe(false)
})

test("concurrent permission.replied waits for in-flight sendCard so Slack buttons are never orphaned", async () => {
  const posting = Promise.withResolvers()
  const release = Promise.withResolvers()
  const f = fixture({ async onCall(method) {
    if (method === "chat.postMessage") {
      posting.resolve()
      await release.promise
      return { ts: "1760000099.000001" }
    }
  } })
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  const ask = f.bridge.event({ type: "permission.asked", data: { sessionID, id: "p-race", action: "edit", resources: ["/src/a"] } })
  await posting.promise
  const reply = f.bridge.event({ type: "permission.replied", data: { sessionID, requestID: "p-race", reply: "once" } })
  release.resolve()
  await Promise.all([ask, reply])
  expect(f.calls.map(c => c.method)).toEqual(["chat.postMessage", "chat.update"])
  expect(f.calls[1].body.ts).toBe("1760000099.000001")
  expect(f.store.request(sessionID, "p-race")).toBeNull()
})

test("permission card still posts when tool preview lookup fails; stale button click resolves card cleanly", async () => {
  const f = fixture()
  f.client.session.message.get = async () => { throw new Error("temporary lookup failure") }
  f.client.permission.reply = async () => { throw { _tag: "PermissionNotFoundError" } }
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  await f.bridge.event({ type: "permission.asked", data: {
    sessionID, id: "p-stale", action: "shell", resources: ["ls"],
    source: { type: "tool", messageID: "m1", id: "t1" },
  } })
  expect(f.calls[0].method).toBe("chat.postMessage")
  const allow = f.calls[0].body.blocks.at(-1).elements[0]
  await f.click(allow)
  expect(f.calls.map(c => c.method)).toEqual(["chat.postMessage", "chat.update"])
  expect(f.calls[1].body.text).toContain("Already resolved")
  expect(f.store.request(sessionID, "p-stale")).toBeNull()
})

test("duplicate prompt failure posts one error; subsequent retry success restores eyes reaction", async () => {
  let attempts = 0
  const f = fixture()
  f.client.session.prompt = async input => {
    attempts++
    if (attempts <= 2) throw new Error("temporary prompt failure")
    f.prompts.push(input)
  }
  await expect(f.send({})).rejects.toThrow("temporary prompt failure")
  await expect(f.send({ type: "message" })).rejects.toThrow("temporary prompt failure")
  expect(f.calls.filter(c => c.method === "chat.postMessage")).toHaveLength(1)
  await f.send({ type: "message" })
  await new Promise(resolve => setImmediate(resolve))
  expect(f.prompts).toHaveLength(1)
  expect(f.feedback.some(c => c.method === "reactions.remove" && c.body.name === "warning")).toBe(true)
  expect(f.store.receiptTs(f.prompts[0].sessionID, f.prompts[0].id)).toBe(ts)
})

test("failed final reply marks receipt with warning instead of white_check_mark on execution.succeeded", async () => {
  const f = fixture({ onCall(method) {
    if (method === "chat.postMessage") throw new Error("slack 500")
  } })
  const sessionID = await beginRun(f)
  await f.bridge.event({ type: "session.inbox.delivered", data: { sessionID, inboxID: f.prompts[0].id } })
  await expect(finalReply(f, sessionID)).rejects.toThrow("slack 500")
  await f.bridge.event({ type: "session.execution.succeeded", data: { sessionID } })
  await new Promise(resolve => setImmediate(resolve))
  expect(f.feedback.filter(c => c.body.name === "warning").map(c => c.body.timestamp)).toEqual([ts])
  expect(f.feedback.filter(c => c.body.name === "white_check_mark")).toBeEmpty()
})

test("progress.note falls back to posting a new note if the previous progress message was deleted", async () => {
  const first = Promise.withResolvers()
  const recovered = Promise.withResolvers()
  let postCount = 0
  const f = fixture({ onCall(method) {
    if (method === "chat.postMessage") {
      postCount++
      if (postCount === 1) first.resolve()
      if (postCount === 2) recovered.resolve()
      return { ts: `176000010${postCount}.000001` }
    }
    if (method === "chat.update") throw Object.assign(new Error(), { code: "message_not_found" })
  } })
  const sessionID = await beginRun(f)
  await f.bridge.note(sessionID, "Step one.")
  await first.promise
  await f.bridge.note(sessionID, "Step two.")
  await recovered.promise
  await new Promise(resolve => setImmediate(resolve))
  expect(f.store.progress(sessionID).ts).toBe("1760000102.000001")
})

test("pending() isolates per-item errors, cleans up un-updatable progress notes and stale receipts, and recovers remaining cards", async () => {
  const f = fixture({ onCall(method, body) {
    if (method === "chat.update" && body.ts === "1760000000.000099") {
      throw Object.assign(new Error(), { code: "cant_update_message" })
    }
  } })
  await f.send({})
  const sessionID = f.prompts[0].sessionID
  // Create a stale progress note whose message cannot be updated.
  f.store.beginProgress(sessionID, "old-run", Date.now() - 60000)
  f.store.progressPosted(sessionID, "old-run", "1760000000.000099")
  // Create a second active session with a pending permission.
  await f.send({ ts: "1760000070.000001" })
  const activeSessionID = f.prompts[1].sessionID
  f.client.session.active = async () => ({ "deleted-session": true, [activeSessionID]: true })
  f.client.session.inbox = { list: async () => [] }
  f.client.permission.list = async ({ sessionID: id }) => id === activeSessionID
    ? [{ sessionID: activeSessionID, id: "p-recover", action: "edit", resources: ["/a"] }] : []
  f.client.session.form.list = async () => []

  await f.bridge.pending()
  await new Promise(resolve => setImmediate(resolve))

  expect(f.store.progress(sessionID)).toBeNull()
  expect(f.store.receiptTs(sessionID, f.prompts[0].id)).toBeUndefined()
  expect(f.calls.some(c => c.method === "chat.postMessage" && c.body.text.includes("Permission: edit"))).toBe(true)
})

test("thread_broadcast replies and <@BOT|name> mentions are accepted", async () => {
  const f = fixture()
  await f.send({ text: "<@UB|mlody> start here" })
  await f.send({ type: "message", subtype: "thread_broadcast", thread_ts: ts, ts: "1760000005.000001", text: "broadcast reply", user: "U2" })
  expect(f.prompts).toHaveLength(2)
  expect(f.prompts[0].text).toBe("start here")
  expect(f.prompts[1].text).toBe("broadcast reply")
})
