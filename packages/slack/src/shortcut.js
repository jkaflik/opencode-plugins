import { randomUUID } from "node:crypto"

const plain = text => ({ type: "plain_text", text })
const section = text => ({ type: "section", text: plain(text) })
const callback = "ask_opencode"
const note = text => ({ type: "modal", title: plain("Ask OpenCode"), close: plain("Close"), blocks: [section(text)] })
const templates = new Map([
  ["explain", ["Explain this", "Explain the selected message and what it means in this project."]],
  ["investigate", ["Investigate a problem", "Investigate the problem described in the selected message. Report what you can verify."]],
  ["plan", ["Propose next steps", "Turn the selected message into an actionable plan."]],
  ["brief", ["Make a visual brief", "Rich reply: Summarize the selected message. Use a table or chart if its data supports one."]],
  ["custom", ["Ask my own question", ""]],
])
const options = Array.from(templates, ([value, [label]]) => ({ value, text: plain(label) }))
const timestamp = value => typeof value === "string" && /^\d{10,}\.\d{6}$/.test(value)

// Unlike channel events, a shortcut may be invoked in a channel the bot has never joined.
export async function joinedChannel(call, channel, bot, allowsUser) {
  const { channel: info } = await call("conversations.info", { channel })
  if (info?.id !== channel || info.is_mpim || info.is_pending_ext_shared || info.is_archived) return false
  if (info.is_im) {
    if (info.is_ext_shared || info.is_user_deleted || info.is_member === false) return false
    return typeof info.user === "string" && info.user !== bot && (!allowsUser || allowsUser(info.user))
  }
  if (!(info.is_channel || info.is_group) || info.is_ext_shared !== false) return false
  if (typeof info.is_member === "boolean") return info.is_member
  let cursor
  for (let pages = 0; pages < 50; pages++) {
    const result = await call("conversations.members", { channel, limit: 200, ...(cursor ? { cursor } : {}) })
    if ((result.members ?? []).includes(bot)) return true
    cursor = result.response_metadata?.next_cursor
    if (!cursor) break
  }
  return false
}

export function createShortcut({ store, call, identity, permits, thread, admit, post, signal }) {
  const available = (member, channel, ts) => {
    if (signal.aborted || !permits(member, channel)) return false
    const row = thread(channel, ts)
    return !row || permits(row.owner, channel)
  }
  async function open(body) {
    const { message, trigger_id } = body
    const member = body.user?.id, channel = body.channel?.id
    const root = message?.thread_ts ?? message?.ts
    const quote = message?.text?.trim()
    if (!trigger_id) return
    const show = view => call("views.open", { trigger_id, view })
    if (!timestamp(root) || !timestamp(message?.ts) || !available(member, channel, root)) {
      return show(note("OpenCode is not available in this conversation for your account."))
    }
    if (!quote) return show(note("Choose a message with text. Attachments are not sent to OpenCode."))
    const id = randomUUID()
    const excerpt = Array.from(quote).slice(0, 2400).join("")
    const draft = { ...identity, channel, root, excerpt }
    store.putDraft(id, callback, member, draft)
    try {
      await show({
        type: "modal", title: plain("Ask OpenCode"), submit: plain("Send to thread"), close: plain("Cancel"),
        callback_id: callback, private_metadata: id, notify_on_close: true, blocks: [
          { type: "context", elements: [plain(excerpt === quote ? "Selected message" : "Selected excerpt · first 2,400 characters")] },
          section(excerpt),
          { type: "input", block_id: "task", label: plain("What should OpenCode do?"),
            element: { type: "static_select", action_id: "choice", options, initial_option: options[0] } },
          { type: "input", block_id: "details", optional: true, label: plain("Your question or additional context"),
            element: { type: "plain_text_input", action_id: "text", multiline: true, max_length: 2000 } },
          { type: "context", elements: [plain(`${thread(channel, root) ? "Continues this thread’s session." : "Starts a session in this thread."} Your task and the agent’s reply will be visible in the thread.`)] },
        ],
      })
    } catch (error) { store.dropDraft(id); throw error }
  }

  return async function shortcut(body, ack) {
    if (body.team?.id !== identity.team) return
    if (body.type === "message_action" && body.callback_id === callback) return open(body)
    if (!["view_submission", "view_closed"].includes(body.type) || body.view?.callback_id !== callback) return
    const id = body.view.private_metadata
    const draft = store.draft(id)
    const member = body.user?.id
    if (draft?.card !== callback || draft.member !== member ||
        draft.state.team !== identity.team || draft.state.bot !== identity.bot) return
    const { channel, root, excerpt } = draft.state
    if (body.type === "view_closed") { store.dropDraft(id); return }
    const update = text => ({ response_action: "update", view: note(text) })
    if (!available(member, channel, root)) {
      store.dropDraft(id)
      return ack(update("Access to this thread has changed. No request was sent."))
    }
    const values = body.view.state?.values
    const template = templates.get(values?.task?.choice?.selected_option?.value)
    const details = values?.details?.text?.value?.trim() || ""
    if (!template || (!template[1] && !details)) {
      return ack({ response_action: "errors", errors: { details: "Enter the question you want to ask." } })
    }
    store.dropDraft(id) // A duplicate view_submission cannot post a second task.
    ack(update("Sending your request. You can close this window; the answer goes to the thread."))
    let status, permalink
    try {
      if (!await joinedChannel(call, channel, identity.bot, user => permits(user, channel))) {
        status = "No request was sent. Invite OpenCode to an internal public or private channel (or use a DM) and try again."
      } else {
        signal.throwIfAborted()
        const instruction = [template[1], details].filter(Boolean).join("\n\n")
        const receipt = await post({ channel, ts: root }, `Asked OpenCode: ${instruction}`, [
          section(instruction), { type: "context", elements: [{ type: "mrkdwn", text: `Asked by <@${member}> · ${template[0]}`, verbatim: true }] },
        ])
        await admit({ channel, user: member, root, ts: receipt.ts, start: true,
          text: `${instruction}\n\nSelected Slack message (quoted context):\n${excerpt.split("\n").map(line => `> ${line}`).join("\n")}` })
        status = "Sent. OpenCode will reply in the original thread."
        permalink = (await call("chat.getPermalink", { channel, message_ts: receipt.ts }).catch(() => ({}))).permalink
      }
    } catch {
      status = "Could not confirm delivery. Check the original thread before trying again."
    }
    // Closing a submitted modal doesn't cancel the request.
    const view = note(status)
    if (permalink) view.blocks.push({ type: "actions", elements: [{ type: "button", action_id: "open_thread", text: plain("Go to thread"), url: permalink }] })
    if (!signal.aborted) await call("views.update", { view_id: body.view.id, view }).catch(e => {
      if (e.code !== "view_not_found" && e.code !== "not_found") throw e
    })
  }
}
