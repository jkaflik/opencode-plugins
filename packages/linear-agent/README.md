# OpenCode Linear Agent

Server plugin for OpenCode 2.4.2. Delegating or mentioning the app in Linear opens a session; replies in the thread return to the same session. The agent gets Linear MCP under the app identity plus two tools: `linear_session_ask` (ask a question) and `linear_session_complete` (report the result). A `stop` signal interrupts execution.

```
Linear → Funnel → 127.0.0.1:7941/hooks/linear → plugin in the OpenCode process
                                                  ├─ SQLite: deliveries and bindings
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

3. Set up a [Linear OAuth application](https://linear.app/developers/agents) with the **Agent session events** webhook category. Install it with `actor=app`, `app:assignable`, optionally `app:mentionable`, and the scopes needed to work on issues (`read`, `write` if the agent should modify them). Initial OAuth authorization happens outside the plugin. Store the grant outside the repository in a file with `0600` permissions:

   ```json
   {
     "access_token": "<app access token>",
     "refresh_token": "<installation refresh token>",
     "expires_at": 1800000000000
   }
   ```

   `expires_at` is the **actual** expiration timestamp in milliseconds since the Unix epoch: `Date.now() + expires_in * 1000` at token exchange time. The plugin refreshes the grant and atomically writes the new token pair; the directory must be writable. If another process manages the token, provide only `access_token` and atomically replace the file before expiration. The plugin checks the file every 30 s and reloads MCP.

4. Set the process environment:

   | Variable | Value |
   |---|---|
   | `LINEAR_AGENT_DIRECTORY` | Full path to the dedicated checkout |
   | `LINEAR_STATE_DIRECTORY` | Private, persistent directory outside the checkout for the queue database |
   | `LINEAR_GRANT_FILE` | Full path to the grant file |
   | `LINEAR_CLIENT_ID`, `LINEAR_ORGANIZATION_ID` | OAuth app ID and Linear workspace ID |
   | `LINEAR_WEBHOOK_SECRET` | Webhook signing secret |
   | `LINEAR_CLIENT_SECRET` | Required for automatic grant refresh |
   | `LINEAR_WEBHOOK_PORT`, `LINEAR_OPENCODE_PORT` | Optional, defaults to `7941` and `4096`; pick two free ports |

5. From the plugin directory, run `bun run start`. The launcher starts a private `opencode serve`, authenticates locally, and activates the plugin before printing `Linear webhook ready`. No TUI is required. For hosts that need automatic startup on reboot, use the same command under a service manager (e.g., systemd: `WorkingDirectory` pointing to the plugin directory, `ExecStart` calling `bun /full/path/scripts/serve.ts` directly, `Restart=on-failure`). The service account must have `opencode` in `PATH` and access to the configured model provider.
6. Point [Tailscale Funnel](https://tailscale.com/docs/reference/tailscale-cli/funnel) **at the webhook port**: `tailscale funnel --bg http://127.0.0.1:7941`. In Linear, set the webhook URL to the Funnel URL with the `/hooks/linear` suffix. `GET /hooks/linear` should return `405`, and `/api/info` through Funnel should return `404`. Then delegate a test issue to the agent.

## Deliveries and state

`200` means the event was durably stored in SQLite. The receiver verifies the HMAC over the raw request body, the signed payload timestamp (±60 s), and the installation. The deduplication key comes from the signed session or activity ID. After a restart, the plugin resumes the queue; on uncertain outcomes, it reuses the same session, message, and activity IDs. A message received before delegation waits for `created`. Delivery failures are retried with backoff up to one minute. Handled delivery bodies are deleted from the table while deduplication keys remain.

One instance serves one installation and one directory. MCP runs with app permissions for that entire directory. The service account, configured tools, and code executed by the agent share a trust boundary. Task-level questions go to Linear; interactive OpenCode tool permissions are not forwarded to Linear.

## Testing without a Linear account

```sh
bun run check
bun test
python3 test/headless.py
```

The Bun tests verify signatures, session bindings, delivery retries, stop signals, and response tools against mocked APIs. The headless test starts a local OpenCode instance twice against the same temporary data directory and verifies webhook behavior across restarts. It does not require a Linear account, a model, or a public tunnel.
