import { randomUUID } from "node:crypto"
import { choices, formPage, readPage } from "./forms.js"

const plain = text => ({ type: "plain_text", text })
const header = text => ({ type: "header", text: plain(text.slice(0, 150)) })
const section = text => ({ type: "section", text: plain(text) })
const button = (action_id, text, value, style) => ({ type: "button", text: plain(text), action_id, value, ...(style ? { style } : {}) })
const actions = elements => ({ type: "actions", elements })
const quickChoices = form => {
  const field = form.fields[0]
  if (form.fields.length !== 1 || field.hidden || field.when?.length || !["boolean", "string"].includes(field.type)) return []
  const options = choices(field)
  return options.length <= 4 && options.every(o => o.label.length <= 75) ? options : []
}

export function createInteractions({ store, client, call, post, identity, active, permits, queue, signal }) {
  const opts = { signal }
  async function sendCard(row, kind, request) {
    const target = request.sessionID
    const card = store.request(target, request.id)
    if (card?.ts) return
    const key = card?.key ?? randomUUID()
    let title, text, blocks
    if (kind === "permission") {
      title = `Permission: ${request.action}`
      let tool = ""
      if (request.source?.type === "tool") {
        const message = await client.session.message.get({ sessionID: target, messageID: request.source.messageID }, opts)
        const part = message.content.find(p => p.type === "tool" && p.id === request.source.id)
        if (part?.state?.input) tool = `${part.name}: ${JSON.stringify(part.state.input, null, 2)}`
      }
      text = [title, ...request.resources, request.message, tool].filter(Boolean).join("\n")
      const buttons = []
      blocks = [header("Permission requested")]
      if (text.length <= 36000) {
        blocks.push(...text.match(/[\s\S]{1,2800}/gu).map(section))
        buttons.push(button("allow_once", "Allow once", key, "primary"))
      } else {
        text = `${title}\nReview the full request in OpenCode before granting access.`
        blocks.push(section(text))
      }
      buttons.push(button("deny", "Deny", key, "danger"))
      blocks.push(actions(buttons))
    } else {
      title = request.title || "OpenCode has a question"
      const field = request.fields.find(f => !f.hidden && !f.when?.length)
      const quick = quickChoices(request)
      text = [title, field?.title, field?.description].filter((s, i, a) => s && a.indexOf(s) === i).join("\n")
      blocks = [header(title)]
      const detail = text.slice(title.length).trim()
      if (detail) blocks.push(section(detail.slice(0, 3000)))
      const buttons = quick.map((o, i) => button(`choose_${i}`, o.label, key))
      if (!quick.length || field.custom || !field.required) buttons.push(button("answer", quick.length ? "More options…" : "Answer", key))
      buttons.push(button("dismiss", "Dismiss", key))
      blocks.push(actions(buttons))
    }
    if (!card) store.addCard({ key, target, request: request.id, root: row.id, kind })
    store.describeCard(key, title)
    const result = await post(row, text.slice(0, 3800), blocks)
    store.posted(key, result.ts)
  }

  async function resolveCard(card, row, message) {
    const title = store.cardTitle(card.key) ?? "OpenCode"
    store.dropCard(card.key)
    if (card.ts) await call("chat.update", { channel: row.channel, ts: card.ts, text: `${title} · ${message}`,
      blocks: [header(title), { type: "context", elements: [plain(message)] }], mrkdwn: false })
  }

  async function openForm(card, member, trigger) {
    const form = await client.session.form.get({ sessionID: card.target, formID: card.request }, opts)
    if (form.state.status !== "pending") return
    const id = randomUUID()
    const page = formPage(form, `${id}/0`)
    store.putDraft(id, card.key, member, { form, start: 0, prior: {} })
    try { await call("views.open", { trigger_id: trigger, view: page.view }) }
    catch (error) { store.dropDraft(id); throw error }
  }

  // Everything before ack() is local: no Slack or OpenCode round trip within Slack's 3-second deadline.
  async function submitView(body, ack) {
    const [id, cursor] = (body.view?.private_metadata ?? "").split("/")
    const draft = store.draft(id)
    const card = draft ? store.card(draft.card) : store.card(id) // Modal opened by v0.1 before upgrade.
    const row = card && store.thread(card.root)
    const member = body.user?.id
    if (card?.kind !== "form" || !active(row) || !permits(member, row.channel) ||
        (draft && (draft.member !== member || String(draft.state.start) !== cursor))) return
    if (body.type === "view_closed") { if (draft) store.dropDraft(id); return }
    const native = { sessionID: card.target, formID: card.request }
    try {
      const { form, start, prior } = draft?.state ?? { form: await client.session.form.get(native, opts), start: 0, prior: {} }
      const page = formPage(form, body.view.private_metadata, start, prior)
      const { answer, errors } = readPage(page, body.view.state.values)
      if (Object.keys(errors).length) { ack({ response_action: "errors", errors }); return }
      if (page.next < form.fields.length) {
        const next = formPage(form, `${id}/${page.next}`, page.next, answer)
        store.putDraft(id, card.key, member, { form, start: page.next, prior: answer })
        ack({ response_action: "update", view: next.view })
        return
      }
      if (draft) store.dropDraft(id)
      ack()
      await client.session.form.reply({ ...native, answer }, opts)
    } catch {
      ack()
      if (active(row)) await post(row, "The answer was not confirmed. Open the question again to review it.")
    }
  }

  async function interactive(body, ack = () => {}) {
    if (body.team?.id !== identity.team) return
    if (["view_submission", "view_closed"].includes(body.type) && body.view?.callback_id === "slack_socket_answer") {
      return submitView(body, ack)
    }
    const action = body.actions?.[0]
    if (body.type !== "block_actions" || typeof action?.value !== "string") return
    const key = action.value
    await queue(key, async () => {
      const card = store.card(key)
      const row = card && store.thread(card.root)
      const member = body.user?.id
      if (!active(row) || !permits(member, row.channel) || body.channel?.id !== row.channel ||
          body.message?.ts !== card.ts || body.message?.thread_ts !== row.ts) return
      try {
        if (card.kind === "permission") {
          const native = { sessionID: card.target, requestID: card.request }
          const decisions = new Map([["allow_once", "once"], ["deny", "reject"]])
          const decision = decisions.get(action.action_id)
          if (!decision) return
          await client.permission.reply({ ...native, decision }, opts)
        } else {
          const native = { sessionID: card.target, formID: card.request }
          if (action.action_id === "answer") return await openForm(card, member, body.trigger_id)
          if (action.action_id === "dismiss") return await client.session.form.cancel(native, opts)
          const choice = /^choose_([0-3])$/.exec(action.action_id)
          if (!choice) return
          const form = await client.session.form.get(native, opts)
          if (form.state.status !== "pending") return resolveCard(card, row, "Question already closed")
          const option = quickChoices(form)[Number(choice[1])]
          if (option) await client.session.form.reply({ ...native, answer: { [form.fields[0].key]: option.value } }, opts)
        }
      } catch {
        if (active(row)) await post(row, "Could not apply that interaction. Check the pending request in OpenCode or try the button again.")
      }
    })
  }
  return { sendCard, resolveCard, interactive }
}
