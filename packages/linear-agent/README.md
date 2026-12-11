# OpenCode Linear Agent

Server plugin for OpenCode 2.4.2. Delegating or mentioning the app in Linear opens a session; replies in the thread return to the same session. The agent gets Linear MCP under the app identity plus two tools: `linear_session_ask` (ask a question) and `linear_session_complete` (report the result). A `stop` signal interrupts execution.

```
Linear → Funnel → 127.0.0.1:7941/hooks/linear → plugin in the OpenCode process
                                                  ├─ SQLite: deliveries and bindings
                                                  ├─ OAuth callback: /hooks/linear/oauth/callback
                                                  ├─ session in a fixed repository
                                                  └─ Linear MCP / Agent Activities
```

## Running on a host

1. Install OpenCode 2.4.2, Bun, and plugin dependencies (`bun install --frozen-lockfile` in this directory). Prepare a dedicated checkout and configure its OpenCode model and permissions. MVP sessions share this checkout; concurrent edits to the same files are not isolated.
2. In the `opencode.json` of **the checkout where the agent will work**, add the plugin to the list while keeping existing configuration:

   ```json
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/full/path/to/opencode-plugins/packages/linear-agent"]
   }
   ```

3. Set up a [Linear OAuth application](https://linear.app/developers/agents) with:
   - **Webhook URL**: `<public-url>/hooks/linear` with the **Agent session events** category enabled.
   - **Callback URL**: `<public-url>/hooks/linear/oauth/callback`.

4. Set the process environment:

   | Variable | Value |
   |---|---|
   | `LINEAR_AGENT_DIRECTORY` | Full path to the dedicated checkout |
   | `LINEAR_STATE_DIRECTORY` | Private, persistent directory outside the checkout for the queue database |
   | `LINEAR_GRANT_FILE` | Full path where the OAuth grant JSON is stored (created automatically by `/linear-connect`, `0600`) |
   | `LINEAR_CLIENT_ID`, `LINEAR_CLIENT_SECRET` | OAuth app client ID and secret |
   | `LINEAR_WEBHOOK_SECRET` | Webhook signing secret |
   | `LINEAR_PUBLIC_URL` (or `LINEAR_REDIRECT_URI`) | Public Funnel origin (e.g. `https://czujna-jola-linear.tailnet.ts.net`), used to build `/hooks/linear/oauth/callback` |
   | `LINEAR_ORGANIZATION_ID` | Optional Linear workspace ID guard; if omitted, discovered automatically on `/linear-connect` and saved in the grant file |
   | `LINEAR_OAUTH_SCOPES` | Optional comma-separated scopes (default: `read,write,app:assignable,app:mentionable`) |
   | `LINEAR_WEBHOOK_PORT`, `LINEAR_OPENCODE_PORT` | Optional, defaults to `7941` and `4096`; pick two free ports |

5. From any OpenCode session in the configured directory, run `/linear-connect` (or `/linear-connect update` to update scopes on an existing installation). Open the one-time OAuth 2.0 + PKCE link (valid for 10 minutes) in your browser; `/hooks/linear/oauth/callback` verifies state and workspace, writes `LINEAR_GRANT_FILE` atomically (`0600`), activates `linear-app` MCP immediately without restarting, and refreshes rotating tokens automatically every 30 s.
6. From the plugin directory, run `bun run start` (or run inside `opencode serve --service`). Point [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel) **at the webhook port**: `tailscale funnel --bg http://127.0.0.1:7941` (or a Kubernetes Tailscale Funnel Ingress with prefix `/hooks/linear`). `GET /hooks/linear` should return `405`, and `/api/info` through Funnel should return `404`. Then delegate a test issue to the agent.

## Deliveries and state

`200` means the event was durably stored in SQLite. The receiver verifies the HMAC over the raw request body, the signed payload timestamp (±60 s), and the installation. The deduplication key comes from the signed session or activity ID. After a restart, the plugin resumes the queue; on uncertain outcomes, it reuses the same session, message, and activity IDs. A message received before delegation waits for `created`. Delivery failures are retried with backoff up to one minute. Handled delivery bodies are deleted from the table while deduplication keys remain.

One instance serves one installation and one directory. MCP runs with app permissions for that entire directory. The service account, configured tools, and code executed by the agent share a trust boundary. Task-level questions go to Linear; interactive OpenCode tool permissions are not forwarded to Linear.

## Testing without a Linear account

```sh
bun run check
bun test
python3 test/headless.py
```

The Bun tests verify signatures, OAuth PKCE flow, session bindings, delivery retries, stop signals, and response tools against mocked APIs. The headless test starts a local OpenCode instance twice against the same temporary data directory and verifies webhook behavior across restarts. It does not require a Linear account, a model, or a public tunnel.
