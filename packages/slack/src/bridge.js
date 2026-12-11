import { createHash } from "node:crypto"
import { allows, isDirectMessage } from "./settings.js"
import { createInteractions } from "./interactions.js"
import { publishReply, richInstructions } from "./messages.js"
import { createShortcut } from "./shortcut.js"
import { createProgress } from "./progress.js"
import { runSlackTool } from "./slack-tools.js"
import { collectPromptFiles, normalizeSlackFiles } from "./files.js"

const hash = (...parts) => createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 28)
const isTs = ts => typeof ts === "string" && /^\d{10,}\.\d{6}$/.test(ts)

export function serialQueue() {
  const tails = new Map()
  return (key, fn) => {
    const task = (tails.get(key) ?? Promise.resolve()).catch(() => {}).then(fn)
    tails.set(key, task)
    const done = () => { if (tails.get(key) === task) tails.delete(key) }
    void task.then(done, done)
    return task
  }
}

export function createBridge({ store, config, identity, client, call, download, upload, signal, track = task => task,
  report = () => console.error("[slack-socket] Could not deliver a progress note.") }) {
  const { team, bot } = identity
  const queue = serialQueue()
  const opts = { signal }
  const active = row => !signal.aborted && row?.team === team && row.bot === bot && allows(config, row.owner, row.channel)
  const post = (row, text, blocks, mrkdwn = false) => call("chat.postMessage", {
    channel: row.channel, thread_ts: row.ts, text, ...(blocks ? { blocks } : {}),
    mrkdwn, link_names: false, unfurl_links: false, unfurl_media: false,
  })
  const progress = createProgress({ store, call, post, active, queue, signal, track, report })
  const instructed = new Set()
  const promptFilesCache = new Map()
  const permits = (member, channel) => allows(config, member, channel)
  const threadID = (channel, root) => `ses_${hash(team, bot, channel, root)}`
  const { sendCard, resolveCard, interactive: cardAction } = createInteractions({ store, client, call, post, identity, active, queue, signal, permits })
  const shortcut = createShortcut({ store, call, identity, permits, post, signal, admit,
    thread: (channel, root) => store.thread(threadID(channel, root)) })
  function interactive(body, ack = () => {}) {
    if (body.type === "message_action" || body.view?.callback_id === "ask_opencode") return shortcut(body, ack)
    return cardAction(body, ack)
  }

  // Cosmetic calls may be unavailable in older installations. Never delay admission or an approval on them.
  const feedback = serialQueue()
  function indicator(row, fn) {
    void feedback(row.id, async () => { if (active(row)) await fn() }).catch(() => {})
  }
  function finish(row, emoji, ts = null) {
    const receipts = store.finishReceipts(row.id, ts)
    if (!receipts.length) return
    for (const receipt of receipts) {
      const target = { channel: row.channel, timestamp: receipt.ts }
      indicator(row, () => call("reactions.remove", { ...target, name: "eyes" }))
      if (emoji) indicator(row, () => call("reactions.add", { ...target, name: emoji }))
    }
    indicator(row, () => call("assistant.threads.setStatus", { channel_id: row.channel, thread_ts: row.ts, status: "" }))
  }

  async function incoming(payload) {
    const e = payload.event
    if (payload.team_id !== team || payload.is_ext_shared_channel || !e ||
        !["message", "app_mention"].includes(e.type) || e.bot_id ||
        (e.subtype && e.subtype !== "file_share") || e.user === bot ||
        e.channel_type === "mpim" || !allows(config, e.user, e.channel) || !isTs(e.ts) ||
        (e.text !== undefined && typeof e.text !== "string")) return
    if (payload.authorizations?.length && !payload.authorizations.some(a => a.user_id === bot)) return
    const ts = e.thread_ts ?? e.ts
    if (!isTs(ts)) return
    const rawText = e.text ?? ""
    const mention = `<@${bot}>`
    const mentioned = e.type === "app_mention" || rawText.includes(mention)
    const isDm = e.channel_type === "im" || isDirectMessage(e.channel)
    const text = rawText.replaceAll(mention, "").replace(/<(https?:\/\/[^>|]+)\|([^>]+)>/g, "[$2]($1)")
      .replace(/<(https?:\/\/[^>]+)>/g, "$1").replace(/&(amp|lt|gt);/g, (_, entity) => ({ amp: "&", lt: "<", gt: ">" })[entity]).trim()
    const rawFiles = normalizeSlackFiles(e.files)
    const allowAttachmentOnly = config.allowAttachmentOnly !== false
    if (!e.thread_ts && !mentioned && !isDm) return
    if (!text && (!allowAttachmentOnly || rawFiles.length === 0)) return
    const isReply = Boolean(e.thread_ts && e.thread_ts !== e.ts)
    const replyToBot = isReply && e.parent_user_id === bot
    return admit({ channel: e.channel, user: e.user, ts: e.ts, root: ts, text, files: rawFiles, start: mentioned || isDm || replyToBot, replyToBot, isReply })
  }

  async function admit({ channel, user, root, ts, text, files: rawFiles = [], start, replyToBot = false, isReply = false }) {
    const id = threadID(channel, root)
    await queue(id, async () => {
      signal.throwIfAborted()
      let row = store.thread(id)
      let opening = null
      if (!row) {
        const tracked = isReply ? store.botPost(id) : null
        const knownPost = tracked?.team === team && tracked.bot === bot && tracked.channel === channel && tracked.ts === root ? tracked : null
        if (!start && !knownPost) return
        if (knownPost?.text) opening = knownPost.text
        else if (replyToBot) {
          const page = await call("conversations.replies", { channel, ts: root, limit: 1 }).catch(() => null)
          const rootMsg = page?.messages?.find(m => m.ts === root) ?? page?.messages?.[0]
          if (rootMsg?.ts === root && typeof rootMsg.text === "string") opening = rootMsg.text
        }
        // A caller-supplied ID also recovers a create that completed before the mapping was written.
        let session
        try { session = await client.session.get({ sessionID: id }, opts) }
        catch (error) {
          if (error._tag !== "SessionNotFoundError") throw error
          const titleSource = text || rawFiles[0]?.name || rawFiles[0]?.title || "Attachment"
          session = await client.session.create({ id, title: `Slack · ${titleSource.slice(0, 72)}`,
            ...(config.agent ? { agent: config.agent } : {}),
            metadata: { slackThread: `${team}/${bot}/${channel}/${root}` } }, opts)
        }
        if (session.id !== id || session.metadata?.slackThread !== `${team}/${bot}/${channel}/${root}`) throw new Error("Slack session identity mismatch")
        row = { id, team, bot, channel, ts: root, owner: user }
        store.bind(row)
        if (knownPost) store.dropPost(id)
      }
      if (!active(row)) return
      if (!instructed.has(id)) {
        await client.session.instructions.entry.put({ sessionID: id, key: "slack-project",
          value: "This conversation is a Slack thread. Start in the default location. When the task identifies a different project, use slack_set_project with its existing absolute directory. If the project is ambiguous, ask the user. During longer work, use slack_progress_note sparingly for a short public update in the user's language when you have a concrete goal or a verified finding worth sharing. Skip updates for quick replies. Reply normally in this session." }, opts)
        instructed.add(id)
      }
      // app_mention and message.* can describe the same message; OpenCode makes admission by message ID idempotent.
      const messageID = `msg_${ts.replace(".", "")}${hash(id, ts).slice(0, 12)}`
      if (store.receipt(messageID, id, ts)) {
        indicator(row, () => call("reactions.add", { channel: row.channel, timestamp: ts, name: "eyes" }))
        indicator(row, () => call("assistant.threads.setStatus", { channel_id: row.channel, thread_ts: row.ts, status: "is working on your request…" }))
      }
      let attached = promptFilesCache.get(messageID)
      if (!attached || (attached.rawCount === 0 && rawFiles.length > 0)) {
        attached = rawFiles.length && download
          ? { ...(await collectPromptFiles(rawFiles, download, signal)), rawCount: rawFiles.length }
          : { files: [], notes: rawFiles.length ? ["[Attachments omitted: file download is not configured]"] : [], rawCount: rawFiles.length }
        if (promptFilesCache.size >= 256) promptFilesCache.delete(promptFilesCache.keys().next().value)
        promptFilesCache.set(messageID, attached)
      }
      const baseText = [
        text || (attached.files.length ? "User attached file(s) from Slack." : ""),
        ...attached.notes,
      ].filter(Boolean).join("\n\n")
      const excerpt = opening?.trim() ? Array.from(opening.trim()).slice(0, 2400).join("") : ""
      const contextual = excerpt
        ? `${baseText}\n\nYour opening Slack message in this thread:\n${excerpt.split("\n").map(line => `> ${line}`).join("\n")}`
        : baseText
      const prompt = /^rich reply:\s*\S/i.test(text) ? `${contextual}\n\n${richInstructions}` : contextual
      await client.session.prompt({
        sessionID: id, id: messageID, text: prompt,
        ...(attached.files.length ? { files: attached.files } : {}),
        metadata: { slackUser: user },
      }, opts)
    }).catch(async error => {
      if (signal.aborted) return
      const row = store.thread(id)
      if (active(row)) finish(row, "warning", ts)
      await post({ channel, ts: root }, "OpenCode could not accept this message. Check the session and selected agent in OpenCode.")
      throw error
    })
  }

  async function rootOf(target) {
    const seen = new Set()
    for (let id = target; id && !seen.has(id);) {
      seen.add(id)
      const row = store.thread(id)
      if (row) return row
      const session = await client.session.get({ sessionID: id }, opts)
      id = session.parentID
    }
  }

  async function event({ id, created, type, data }) {
    if (signal.aborted) return
    const target = data.form?.sessionID ?? data.sessionID
    if (type === "permission.replied" || type === "form.replied" || type === "form.cancelled") {
      const card = store.request(target, data.requestID ?? data.id)
      const row = card && store.thread(card.root)
      if (active(row)) {
        const outcome = { once: "Allowed once", always: "Approval saved", reject: "Denied" }
        await resolveCard(card, row, type === "permission.replied" ? outcome[data.reply] ?? data.reply :
          type === "form.cancelled" ? "Dismissed" : "Answer submitted")
      }
      return
    }
    if (type === "permission.asked" || type === "form.created") {
      const row = await rootOf(target)
      if (active(row)) await queue(`card:${target}`, () => sendCard(row, data.form ? "form" : "permission", data.form ?? data))
      return
    }
    const row = store.thread(target)
    if (!active(row)) return
    if (type === "session.execution.started") return progress.start(row, id, created)
    if (type === "session.inbox.delivered") return store.delivered(target, data.inboxID)
    if (type === "session.inbox.cancelled") {
      const ts = store.receiptTs(target, data.inboxID)
      if (ts) finish(row, null, ts)
      return
    }
    if (type === "session.execution.succeeded") {
      finish(row, "white_check_mark")
      return progress.end(row, "OpenCode finished.")
    }
    if (type === "session.execution.interrupted") {
      finish(row, null)
      return progress.end(row, "OpenCode stopped.")
    }
    if (type === "session.execution.failed") {
      finish(row, "warning")
      return progress.render(row, send => send("The agent could not complete its turn. See the session in OpenCode for details."))
    }
    if (type !== "session.step.ended" || !["stop", "length"].includes(data.finish)) return
    const message = await client.session.message.get({ sessionID: target, messageID: data.assistantMessageID }, opts)
    const text = message.content.filter(part => part.type === "text").map(part => part.text).join("\n").trim()
    if (text) await progress.render(row, send => publishReply(text, send))
  }

  async function pending() {
    const previous = store.progressList()
    const running = await client.session.active(opts)
    for (const note of previous) {
      const row = store.thread(note.session)
      if (!running[note.session] && active(row)) await progress.end(row, "This run is no longer active.", note.run)
    }
    for (const id of Object.keys(running)) {
      signal.throwIfAborted()
      if (!active(await rootOf(id))) continue
      const [permissions, forms] = await Promise.all([
        client.permission.list({ sessionID: id }, opts), client.session.form.list({ sessionID: id }, opts),
      ])
      for (const data of permissions) await event({ type: "permission.asked", data })
      for (const form of forms) await event({ type: "form.created", data: { form } })
    }
  }
  async function tool(name, args, context, authorize, authorizeFile) {
    const execution = AbortSignal.any([signal, context.signal])
    execution.throwIfAborted()
    const row = await rootOf(context.sessionID)
    if (row && !active(row)) throw new Error("This Slack thread is no longer authorized.")
    return runSlackTool({ name, args, row, config, identity, authorize, authorizeFile, signal: execution,
      onPost({ channel, ts, text }) {
        if (isTs(ts)) store.trackPost({ id: threadID(channel, ts), team, bot, channel, ts, text })
      },
      call(method, body) {
        execution.throwIfAborted()
        return call(method, body, execution)
      },
      download: download && ((url, reqSignal, options) => {
        execution.throwIfAborted()
        return download(url, reqSignal ?? execution, options)
      }),
      upload: upload && ((url, bytes, reqSignal) => {
        execution.throwIfAborted()
        return upload(url, bytes, reqSignal ?? execution)
      }),
    })
  }
  return { event, incoming, interactive, pending, tool, note: (sessionID, text) => progress.note(store.thread(sessionID), text) }
}
