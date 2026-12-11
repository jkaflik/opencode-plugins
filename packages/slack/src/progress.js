// Only explicitly authored, public progress notes enter this path.
export const progressTool = {
  name: "slack_progress_note",
  description: "In a Slack thread, optionally give the user one short sentence in their language about the current goal or a verified finding during longer work. Use only for meaningful updates. Do not include private reasoning, secrets, tool names, logs or a list of steps. A newer note replaces the previous one; give your final answer normally.",
  input: { type: "object", properties: { text: { type: "string", minLength: 1, maxLength: 240 } }, required: ["text"], additionalProperties: false },
}

const PERMANENT_UPDATE_ERRORS = new Set([
  "message_not_found",
  "cant_update_message",
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "thread_not_found",
])

export function createProgress({ store, call, post, active, queue, signal, track, report }) {
  const pending = new Map()
  const locked = (row, fn) => queue(`progress:${row.id}`, () => { if (active(row)) return fn() })
  function cancel(id) {
    clearTimeout(pending.get(id)?.timer)
    pending.delete(id)
  }
  signal.addEventListener("abort", () => { for (const id of pending.keys()) cancel(id) }, { once: true })

  // Use the ordinary renderer for the final reply. Only its first successfully delivered page
  // replaces the note. An explicitly rejected layout may be retried on the same message.
  function render(row, publish) {
    return locked(row, async () => {
      cancel(row.id)
      const current = store.progress(row.id)
      let ts = current?.ts
      await publish(async (text, blocks, mrkdwn = false) => {
        signal.throwIfAborted()
        if (ts) {
          try {
            await call("chat.update", { channel: row.channel, ts, text, blocks: blocks ?? [], mrkdwn, link_names: false, parse: "none" })
          } catch (error) {
            if (error.code !== "message_not_found" && error.code !== "cant_update_message") throw error
            await post(row, text, blocks, mrkdwn)
          }
          ts = null
          store.endProgress(row.id, current.run)
        } else await post(row, text, blocks, mrkdwn)
      })
      if (current) store.endProgress(row.id, current.run)
    })
  }

  async function settle(row, current, text) {
    try {
      if (current.ts) {
        try { await call("chat.update", { channel: row.channel, ts: current.ts, text, blocks: [], mrkdwn: false }) }
        catch (error) { if (!PERMANENT_UPDATE_ERRORS.has(error?.code)) throw error }
      }
    } finally {
      store.endProgress(row.id, current.run)
    }
  }

  function start(row, run, started) {
    return locked(row, async () => {
      const previous = store.progress(row.id)
      if (previous?.run === run) return
      cancel(row.id)
      if (previous) await settle(row, previous, "Previous run ended.").catch(report)
      store.beginProgress(row.id, run, started)
    })
  }

  function note(row, text) {
    if (!active(row)) throw new Error("Only available in an enabled Slack thread.")
    if (typeof text !== "string" || !text.trim() || Array.from(text).length > 240 || /[\r\n]/.test(text)) {
      throw new Error("Write one short line for the user (up to 240 characters).")
    }
    return locked(row, () => {
      const current = store.progress(row.id)
      if (!current) return // Execution ended, or started while the bridge was offline.
      const buffered = pending.get(row.id)
      if (buffered) { buffered.text = text.trim(); return }
      const next = { text: text.trim() }
      // Wait out short turns; coalesce subsequent edits instead of flooding Slack.
      const wait = current.ts ? 1200 : Math.max(0, current.started + 8000 - Date.now())
      next.timer = setTimeout(() => {
        void track(locked(row, async () => {
          if (pending.get(row.id) !== next) return
          pending.delete(row.id)
          const live = store.progress(row.id)
          if (live?.run !== current.run) return
          const blocks = [{ type: "context", elements: [{ type: "plain_text", text: next.text }] }]
          if (live.ts) {
            try {
              await call("chat.update", { channel: row.channel, ts: live.ts, text: next.text, blocks, mrkdwn: false })
            } catch (error) {
              if (error?.code !== "message_not_found" && error?.code !== "cant_update_message") throw error
              const result = await post(row, next.text, blocks)
              if (result?.ts) store.progressPosted(row.id, live.run, result.ts)
            }
          } else {
            const result = await post(row, next.text, blocks)
            if (result?.ts) store.progressPosted(row.id, live.run, result.ts)
          }
        })).catch(report)
      }, wait)
      next.timer.unref?.()
      pending.set(row.id, next)
    })
  }

  function end(row, text, run) {
    return locked(row, () => {
      const current = store.progress(row.id)
      if (!current || (run && run !== current.run)) return
      cancel(row.id)
      return settle(row, current, text)
    })
  }
  return { start, note, render, end }
}
