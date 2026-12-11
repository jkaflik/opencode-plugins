import { allows, allowsChannel } from "./settings.js"
import { joinedChannel } from "./shortcut.js"
import { collectThreadFiles, normalizeSlackFiles, uploadLocalFiles } from "./files.js"

const target = { type: "string", minLength: 1, description: "Slack message permalink, channel ID, or #channel-name. Omit in a Slack session to use its thread." }
const timestamp = { type: "string", pattern: "^\\d{10,}\\.\\d{6}$", description: "Message timestamp (thread root for reading or posting). Omit when using a permalink." }
const input = (properties, required = []) => ({ type: "object", properties: { target, timestamp, ...properties }, required, additionalProperties: false })

export const slackTools = [
  {
    name: "slack_read_thread",
    description: "Read a page of quoted Slack messages and any attached files. In a Slack session, read only its channel. Pass next_cursor as cursor to continue.",
    input: input({ cursor: { type: "string", minLength: 1 } }),
  },
  {
    name: "slack_post_message",
    description: "Publish a separate plain-text message and/or attach local files. An explicit channel without a timestamp starts a new post. A permalink targets its thread. The final answer in a Slack session is posted automatically; do not send it again.",
    input: input({
      text: { type: "string", maxLength: 4000 },
      files: {
        type: "array", minItems: 1, maxItems: 10,
        description: "Optional local file paths on disk to upload and attach to the Slack message.",
        items: { type: "string", minLength: 1 },
      },
    }),
  },
  {
    name: "slack_add_reaction",
    description: "React to a specific Slack message. A permalink selects the linked reply; with no target or timestamp, react to the current thread's opening message.",
    input: input({ emoji: { type: "string", description: "Slack emoji name, e.g. thumbsup or :thumbsup:." } }, ["emoji"]),
  },
]

async function resolveTarget(call, target, row) {
  if (target === undefined) {
    if (!row) throw new Error("Provide a Slack message link or channel in a local session.")
    return { channel: row.channel, root: row.ts, message: row.ts }
  }
  if (/^[CGD][A-Z0-9]+$/.test(target)) return { channel: target }
  const mention = /^<#([CG][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(target)
  if (mention) return { channel: mention[1] }
  if (target.startsWith("#")) {
    let cursor
    for (let pages = 0; pages < 50; pages++) {
      const page = await call("users.conversations", { types: "public_channel,private_channel", exclude_archived: true, limit: 200, ...(cursor ? { cursor } : {}) })
      const match = (page.channels ?? []).find(channel => `#${channel.name}` === target)
      if (match) return { channel: match.id }
      cursor = page.response_metadata?.next_cursor
      if (!cursor) break
    }
    throw new Error("Slack channel unavailable. Check the name or use its ID.")
  }
  const url = URL.canParse(target) && new URL(target)
  const path = url && /^\/archives\/([CGD][A-Z0-9]+)\/p(\d{10,})(\d{6})\/?$/.exec(url.pathname)
  if (!path || url.protocol !== "https:" || !url.hostname.endsWith(".slack.com")) {
    throw new Error("Use a Slack message permalink, channel ID or #channel-name.")
  }
  const message = `${path[2]}.${path[3]}`
  const root = url.searchParams.get("thread_ts") ?? message
  if (!new RegExp(timestamp.pattern).test(root)) throw new Error("Invalid thread timestamp in permalink.")
  return { channel: path[1], message, root }
}

export async function runSlackTool({ name, args, row, config, identity, call, download, upload, authorize, authorizeFile, onPost, signal }) {
  const destination = await resolveTarget(call, args.target, row)
  const { channel } = destination
  if (!allowsChannel(config, channel) || (name === "slack_read_thread" && row && row.channel !== channel)) {
    throw new Error("This session cannot access the requested Slack channel.")
  }
  if (args.target && destination.root && args.timestamp) throw new Error("Use either a message permalink or a timestamp, not both.")
  const ts = args.timestamp ?? (name === "slack_add_reaction" ? destination.message : destination.root)
  if (ts && !new RegExp(timestamp.pattern).test(ts)) throw new Error("Invalid Slack timestamp.")
  if (!ts && name !== "slack_post_message") throw new Error("Provide a message permalink or timestamp.")
  await authorize(`${identity.team}/${channel}`)
  if (!await joinedChannel(call, channel, identity.bot, user => allows(config, user, channel))) {
    throw new Error("Slack tools require an internal, active channel the bot has joined, or an allowed DM.")
  }

  switch (name) {
    case "slack_read_thread": {
      const page = await call("conversations.replies", { channel, ts, limit: 15, ...(args.cursor ? { cursor: args.cursor } : {}) })
      const rawMessages = page.messages ?? []
      const hasDownloadable = rawMessages.some(message => normalizeSlackFiles(message.files).length > 0)
      if (!hasDownloadable || !download) {
        const messages = rawMessages.map(({ ts, user, bot_id, text }) => ({ ts, author: user ?? bot_id, text: text ?? "" }))
        return { content: JSON.stringify({ channel, messages, next_cursor: page.response_metadata?.next_cursor || null }) }
      }
      const { messages, attachments } = await collectThreadFiles(rawMessages, download, signal)
      const json = JSON.stringify({ channel, messages, next_cursor: page.response_metadata?.next_cursor || null })
      return { content: attachments.length ? [{ type: "text", text: json }, ...attachments] : json }
    }
    case "slack_post_message": {
      const hasText = Boolean(args.text?.trim())
      const filePaths = args.files ?? []
      if (args.files !== undefined && !Array.isArray(args.files)) throw new Error("files must be an array of local file paths.")
      if (!hasText && !filePaths.length) throw new Error("Provide a non-empty Slack message or at least one file.")
      if (filePaths.length) {
        if (!upload) throw new Error("Slack file upload is not configured.")
        const result = await uploadLocalFiles({
          filePaths,
          channel,
          ts,
          text: hasText ? args.text : undefined,
          call,
          upload,
          authorizeFile,
          signal,
        })
        if (!ts && result.ts) onPost?.({ channel, ts: result.ts, text: hasText ? args.text : "" })
        return {
          content: `Posted ${result.count} file(s) to ${channel}${result.ts ? ` (timestamp ${result.ts})` : ts ? ` (thread ${ts})` : ""}.`,
        }
      }
      const posted = await call("chat.postMessage", { channel, ...(ts ? { thread_ts: ts } : {}),
        text: args.text, mrkdwn: false, link_names: false, unfurl_links: false, unfurl_media: false })
      if (!ts && posted?.ts) onPost?.({ channel, ts: posted.ts, text: args.text })
      return { content: `Posted to ${channel} (timestamp ${posted.ts}).` }
    }
    case "slack_add_reaction": {
      const emoji = args.emoji.replace(/^:(.+):$/, "$1")
      if (!/^[\w+-]+(?:::skin-tone-[2-6])?$/.test(emoji)) throw new Error("Use a Slack emoji name, e.g. thumbsup.")
      try { await call("reactions.add", { channel, timestamp: ts, name: emoji }) }
      catch (error) { if (error.code !== "already_reacted") throw error }
      return { content: `Reaction :${emoji}: is on ${channel} message ${ts}.` }
    }
    default: throw new Error("Unknown Slack tool.")
  }
}
