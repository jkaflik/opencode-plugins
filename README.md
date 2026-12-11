# opencode-plugins

Monorepo of OpenCode V2 server plugins managed with Bun workspaces.

## Packages

- `packages/slack` — Slack Socket Mode interface + Desktop settings UI (`opencode-slack-socket`)
- `packages/linear-agent` — Linear Agent Sessions webhook receiver + Linear MCP (`opencode-linear-agent`)
- `packages/loom-bot` — ClickHouse Loom MCP plugin using RFC 8693 workload OIDC token exchange (`opencode-loom-bot`)
- `packages/openbao` — OpenBao KV v2 tools (`openbao_run`, `openbao_check`) using Kubernetes projected ServiceAccount auth with automatic secret redaction (`opencode-openbao`)

## Usage

```sh
bun install --frozen-lockfile
bun test
```

Reference package directories directly in `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "/path/to/opencode-plugins/packages/loom-bot",
    "/path/to/opencode-plugins/packages/slack",
    "/path/to/opencode-plugins/packages/linear-agent",
    "/path/to/opencode-plugins/packages/openbao"
  ]
}
```
