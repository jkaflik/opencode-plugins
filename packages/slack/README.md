# OpenCode Slack Socket

Use your own Slack app as an interface to an OpenCode 2.4.2 agent. The plugin runs inside the local OpenCode service process. It does not require Console, Pipa, a separate Node bot, or a public webhook.

## Setup

1. In [Slack App Management](https://api.slack.com/apps), create an app from `slack-manifest.json`, or merge the manifest settings into your existing app. Install it in your workspace (reinstall after changing permissions). Under **Basic Information → App-Level Tokens**, generate an `xapp-…` token with `connections:write`. Find the `xoxb-…` token under **OAuth & Permissions**.
2. In your global `~/.config/opencode/opencode.json(c)`, **add an entry to the existing** `plugins` list. For a local copy:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/path/to/opencode-plugins/packages/slack"]
   }
   ```

3. **Desktop → Settings → Slack**: enter both tokens, allowed member IDs (`U…`), and optionally channel or DM IDs (`C…`, `G…`, `D…`). If you use a custom agent, enter its ID. Enable Socket Mode and save. **Reload** refreshes the status.
4. **OpenCode Web** (paired with the same service): `/slack-settings` in a regular session opens a settings form for access control, agent, and the enable toggle. Configure tokens in Desktop or via `SLACK_APP_TOKEN` and `SLACK_BOT_TOKEN` **in the service process environment**. Do not paste tokens into chat or the session form: form answers become part of session history. Values saved in Desktop take precedence.
5. Invite the app to a channel and post `@YourBot Find the project with app X`, or send the bot a direct message (DMs do not require `@mention`). Follow-up messages in that thread continue the same session without requiring a mention. Another top-level message or thread starts a separate session. Channels are not mapped to directories: the agent starts in the server's default location and can switch projects in the same session using `slack_set_project`.

## Access and interactions

- **Message to task:** open `⋯` on a message → **Ask OpenCode**. You will see the excerpt sent to the agent. Pick explain, investigate, plan, visual brief, or a custom question. Only **Send to thread** publishes the request and passes the excerpt (up to 2,400 characters) to the agent. Even when invoked on a reply in the middle of a discussion, the session belongs to the original thread. The **Go to thread** button jumps to the posted task.
- **Work status:** 👀 on a message marks admission, ✅ marks completion, and ⚠️ marks an error. Replies containing lists, links, tables, and code blocks are sent to Slack as Markdown. Long replies are split across multiple messages in the same thread.
- **Progress note:** during longer work, the agent can post a single sentence describing what it is checking or has verified. The plugin waits at least 8 seconds after execution starts before publishing. Subsequent notes update the same message, and the final answer replaces it. Questions and approvals still get their own cards. Only text written by the agent for the user is posted; the plugin never forwards private reasoning or raw tool logs.
- **Visualizations:** pick **Make a visual brief** in the shortcut or write e.g. `@YourBot Rich reply: compare response times before and after the change`. The agent can return a card with a table or chart. If Slack rejects the layout, the plugin falls back to a formatted text reply.
- The member allowlist is also enforced on button clicks and direct messages. An empty member list denies everyone. An empty channel list allows any channel the bot has joined as well as 1:1 DMs with allowed members. Messages from other bots, edits, and group DMs (MPIMs) are ignored.
- **Decisions:** permission cards show the operation, resources, and **Allow once / Deny** buttons. Simple questions can be answered with buttons under the message. Modals support text and numeric fields, single- and multi-select, conditional fields, and links to external steps. Once decided, the plugin updates the card and removes buttons; modal answers are not posted to the thread.
- **Updating an existing app:** merge `features.app_home`, `features.shortcuts`, scopes (`im:history`, `im:read`, `files:read`, `files:write`), and `message.im` from the [manifest](slack-manifest.json), then reinstall the app in your workspace. `commands` enables the shortcut, `channels:read`, `groups:read`, and `im:read` allow checking conversation type and bot membership, `files:read` / `files:write` enable reading and uploading file attachments, and `reactions:write` is used for progress indicators. The shortcut never reads channel history and never starts tasks in Slack Connect channels.
- Configuration, thread mappings, and interaction IDs are stored locally in `$XDG_DATA_HOME/opencode-slack/bridge.sqlite` (default `~/.local/share/opencode-slack`). Tokens saved from Desktop are stored in this database with `0600` permissions; they are not encrypted. The settings API only reports whether they are configured.
- The integration uses the **local shared** OpenCode service. Only one installation should consume events for a given Slack app. Events and replies sent while the service is stopped are not replayed from Slack history. Incoming Slack files (images, PDFs, text files, etc., up to 20 MiB per file) are downloaded and passed to OpenCode; `allowAttachmentOnly` (enabled by default) controls whether messages with attachments and no text are admitted.

## Slack tools for the agent

| Example prompt | Tool and behavior |
|---|---|
| “Summarize this thread” | `slack_read_thread` fetches message text and attached files (images/PDFs and text snippets), including messages sent before the bot was invoked. Longer threads are read page by page. |
| “Post the findings and chart to #releases” | `slack_post_message` publishes a separate message and/or attaches local files (`files`). Targeting a channel starts a new thread (replies in bot-started threads do not require an `@mention` and include the opening message as context), while a message permalink replies in that thread. Regular agent responses still post to the conversation automatically. |
| “Add :thumbsup: to this reply: [link]” | `slack_add_reaction` reacts to the specified message. In a Slack session with no target, the reaction goes on the thread's opening message. |

In a local session, provide a Slack permalink or channel (`#name` or ID). Reading and reacting require identifying a message via permalink or channel + Slack timestamp. In a Slack-initiated session, the default target is its thread; reading is restricted to that conversation's channel. All three tools respect the channel allowlist and only operate on active, internal channels the bot has joined.

Each tool has its own OpenCode permission named after the tool, scoped to `workspace_ID/channel_ID` (e.g. `T123/C456`). This lets you allow reading while requiring confirmation before posting. The tools use the bot token and scopes from the current `slack-manifest.json`.

## Development

The server code uses `fetch`, `WebSocket`, and SQLite provided by the OpenCode runtime. After cloning, install package dependencies (`bun install --frozen-lockfile` from the repository root, or `npm ci --legacy-peer-deps` in this package). `bun run build` / `npm run build` builds the Desktop UI via the official preset; the built `dist/gui-experimental.cjs` is checked into the repo. `bun test` runs the test suite without real tokens or a live Slack connection.
