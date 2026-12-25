# OpenCode Gateway

Server plugin that lets other OpenCode instances use models through this one's accounts. A family member's OpenCode sees a few friendly names, such as "Szybki", and holds only a key to the gateway. The ChatGPT sign-in and the Console keys stay here.

```
client's OpenCode → gateway key → plugin in the admin's OpenCode process
                                    ├─ chatgpt: the ChatGPT sign-in OpenCode keeps
                                    └─ console: a separate Console key for each client
```

## Rules it keeps

- **Only listed accounts.** A client reaches a model only through the accounts in its own `accounts` list. A client without `chatgpt` there never uses the ChatGPT subscription.
- **No borrowed keys.** A `key` account has one key per client. Without that client's key the request is refused.
- **Only names from the config.** A provider's own model ID, or a name such as `chatgpt/gpt-5.6-luna`, gets the same answer as a typo.
- **No surprise costs.** The next target is tried only after a network error or a 5xx, before the first byte of the answer. A used-up limit, a missing key or an expired sign-in ends the request instead.
- **Plain refusals.** When an account refuses, the person reads one short Polish sentence, such as "Wykorzystano limit konta ChatGPT. Odnowi się dziś o 18:40."
- **Quiet logs.** Each request is one line with the client, model, target, status and token counts, never a key or a text.

## Setup

Add the package to the config of the OpenCode instance that holds the accounts:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["/full/path/to/opencode-plugins/packages/gateway"],
  "experimental": { "location_idle_timeout": false }
}
```

Without `location_idle_timeout`, OpenCode unloads a project after an hour without a session there, and the gateway with it. OpenCode also loads a project only when something asks for it, so request `/api/plugin` with the header `x-opencode-directory: <directory>` after each start. A health check does that well.

Every setting is a plugin option or an environment variable:

| Option          | Variable                 | Default                             | Meaning                                                        |
| --------------- | ------------------------ | ----------------------------------- | -------------------------------------------------------------- |
| `directory`     | `GATEWAY_DIRECTORY`      | `/workspace`                        | The one project that runs the gateway; the plugin idles in others |
| `port`          | `GATEWAY_PORT`           | `7950`                              | Port to listen on                                              |
| `host`          | `GATEWAY_HOST`           | `127.0.0.1`                         | Address to listen on; `0.0.0.0` in a container                 |
| `configFile`    | `GATEWAY_CONFIG_FILE`    | `/etc/opencode-gateway/config.json` | The config below                                               |
| `keysDirectory` | `GATEWAY_KEYS_DIRECTORY` | `/etc/opencode-gateway-keys`        | One file per client and `key` account                          |

The gateway speaks plain HTTP. Keep its port on a private network and let in only the clients.

`GET /healthz` answers `200` once a valid config is loaded.

## Config

```json
{
  "accounts": {
    "chatgpt": { "type": "connection", "integration": "openai" },
    "console": { "type": "key", "baseURL": "https://opencode.ai/inference/openai/v1" }
  },
  "clients": {
    "anna": { "keyHash": "sha256:<64 hex digits>", "accounts": ["console"] }
  },
  "models": {
    "szybki": { "name": "Szybki", "targets": ["chatgpt/gpt-5.6-luna", "console/gpt-5.6-luna"] },
    "obrazki": { "name": "Obrazki", "type": "image", "targets": ["chatgpt/gpt-image-2", "console/gpt-image-2.5-sunburst"] }
  }
}
```

- **`accounts`**: `connection` uses the ChatGPT sign-in saved in OpenCode. `key` calls an OpenAI-compatible API with the key from the file `<keysDirectory>/<account>-<client>`, here `console-anna`. With `"shared": true` everyone uses one key, from `<account>.shared`, and so one spending limit.
- **`clients`**: who may connect, and through which accounts. The file holds only a hash of each key, so it isn't secret.
- **`models`**: the names clients see. `targets` are tried in order, skipping accounts the client may not use.

The config and the key files are read again when they change, without a restart. A config with a mistake is reported in the log, and the last good one stays.

## Connecting a client

Put this in the client's global config, because OpenCode also draws images outside a project:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "model": "home/szybki",
  "providers": {
    "home": {
      "name": "Domowe modele",
      "package": "@opencode/ai/providers/openai-compatible/responses",
      "settings": {
        "baseURL": "http://gateway.example:7950/v1",
        "apiKey": "{env:GATEWAY_CLIENT_KEY}",
      },
      // Asks the gateway which models this client may use, and for their limits and reasoning efforts.
      "discovery": { "format": "openrouter" },
      // OpenCode takes display names only from here. An image model also needs its type and package.
      "models": {
        "szybki": { "name": "Szybki" },
        "obrazki": {
          "name": "Obrazki",
          "type": "image",
          "package": "@opencode/ai/providers/openai-compatible/images",
        },
      },
    },
  },
  "experimental": { "image_generate": { "model": "home/obrazki" } },
}
```

## Adding a client

1. Make a key and its hash:

   ```sh
   key=$(openssl rand -hex 32)
   printf %s "$key" | openssl dgst -sha256 -r | cut -d' ' -f1
   ```

2. Give the key to the client as `GATEWAY_CLIENT_KEY`.
3. For each `key` account the client may use, create a key with its own spending limit and save it as `<account>-<client>` in the keys directory. In Console, that is a [service account](https://opencode.ai/docs/console/api) with its own [budget](https://opencode.ai/docs/console/budgets).
4. Add the client to `clients` with `sha256:` and the hash.

## Clients without a line each

When something else creates clients, let it sign their keys instead of listing every client here:

```json
"signedClients": { "accounts": ["console"], "except": ["ola"] }
```

A signed key is the client's name, a dot and the name's HMAC-SHA256 in hex, made with the secret from the file `clients.secret` in the keys directory:

```sh
printf '%s.%s\n' anna "$(printf %s anna | openssl dgst -sha256 -hmac "$secret" -r | cut -d' ' -f1)"
```

These clients only get accounts with `"shared": true` or a `connection`. `except` locks out the names in it. A client listed in `clients` can't use a signed key. Changing the secret locks out everyone who isn't listed.

## Revoking a client

Remove its line from `clients`, or add a signed one to `except`. Its next request is refused; an answer already streaming finishes. Then revoke its upstream keys and delete their files.

## Moving to another instance

1. Set up the plugin on the new instance with the same config and key files.
2. Sign in to ChatGPT there. Don't copy OpenCode's data: every renewal replaces the sign-in, so two copies would lock each other out.
3. Point the address the clients use at the new instance.
4. Remove the plugin from the old one.

Clients keep their keys and don't notice the move, apart from requests in progress.

## Testing without real accounts

```sh
bun run check
bun test
bun test/e2e.ts
```

The Bun tests run the gateway against a fake Console and a fake ChatGPT. `test/e2e.ts` needs `opencode` in `PATH`. It starts two real OpenCode servers with home directories of their own, one with the plugin and one as a client, and talks through them: discovery, a conversation with an image and a tool call, used-up limits, image generation, a plugin reload and a revoked client.
