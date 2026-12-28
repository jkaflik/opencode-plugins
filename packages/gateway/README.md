# OpenCode Gateway

Server plugin that lets other OpenCode instances use models through this one's accounts. A family member's OpenCode sees a few friendly names, such as "Szybki", and holds only a key to the gateway. The sign-ins and the providers' keys stay here. The admin decides in an app what stands behind each name.

```
client's OpenCode → gateway key → plugin in the admin's OpenCode process
                                    ├─ chatgpt: the ChatGPT sign-in OpenCode keeps
                                    ├─ go: the OpenCode sign-in it keeps
                                    ├─ console: a Console key, one for all or one for each client
                                    └─ any other provider connected in that OpenCode, if the config says so
```

## Rules it keeps

- **Only allowed accounts.** A client reaches a model only through the accounts it may use. A client without `chatgpt` there never uses the ChatGPT subscription. With `connectedProviders`, everyone may also use the other providers the admin connected.
- **No borrowed keys.** A `key` account has one key per client, or one for everybody if it says `shared`. Without it the account isn't used.
- **Only names from the settings.** A provider's own model ID, or a name such as `chatgpt/gpt-6-luna`, gets the same answer as a typo. Only an account with `expose` also opens its models under their own IDs, at an address of its own.
- **The next source stands in** when one doesn't respond, isn't signed in or doesn't have the model. After a used-up limit or budget it does so only with `pastLimit`, because the next one may cost money. Once a part of the answer is out, nothing takes over.
- **A request fits its source.** A picture goes to the first source that reads pictures. The thinking time is changed to one the source knows. Encrypted thoughts of another source are left out, because a provider refuses the whole conversation over them.
- **Plain refusals.** When nobody answers, the person reads one short Polish sentence about the first source, such as "Wykorzystano limit konta ChatGPT. Odnowi się dziś o 18:40."
- **Quiet logs.** Each request is one line with the client, model, source, status and token counts, never a key or a text.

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
| `stateDirectory` | `GATEWAY_STATE_DIRECTORY` | `$XDG_DATA_HOME/opencode-gateway` | The settings and keys the admin gives in the app; back it up    |

The gateway speaks plain HTTP. Keep its port on a private network and let in only the clients.

`GET /healthz` answers `200` once a valid config is loaded.

## Config

```json
{
  "accounts": {
    "chatgpt": { "type": "connection", "integration": "openai", "name": "ChatGPT" },
    "go": {
      "type": "connection",
      "integration": "opencode",
      "provider": "opencode-go",
      "baseURL": "https://opencode.ai/inference/go/openai/v1"
    },
    "console": { "type": "key", "baseURL": "https://opencode.ai/inference/openai/v1", "shared": true, "key": "opencode" },
    "free": { "type": "direct", "provider": "opencode" }
  },
  "clients": {
    "anna": { "keyHash": "sha256:<64 hex digits>", "accounts": ["go", "console", "free"] }
  },
  "default": "szybki",
  "models": [
    { "id": "szybki", "name": "Szybki", "effort": "low", "sources": ["chatgpt/gpt-6-luna", "go/kimi-k3.2-flash"] },
    { "id": "darmowy", "name": "Darmowy", "sources": ["free/deepseek-v4.1-flash-free"] },
    { "id": "obrazki", "name": "Obrazki", "type": "image", "sources": ["console/gpt-image-2.5-sunburst"] }
  ]
}
```

- **`accounts`**: where models come from.
  - `connection` uses a sign-in saved in OpenCode, which renews it. With `"integration": "openai"` it is ChatGPT. With `"integration": "opencode"` it is an OpenCode account, where one sign-in opens both Go and the models paid from the balance, each at its own `baseURL`. Everyone then shares the limits of Go and the balance. To give the others a budget of their own, use a `key` account.
  - `key` calls an OpenAI-compatible API with the key from the file `<keysDirectory>/<account>-<client>`, here `console-anna`. With `"shared": true` everyone uses one key, from `<key>.shared`, and so one spending limit. Accounts with the same `key` share it.
  - `direct` is for free models, which their provider only gives to OpenCode itself. The gateway never asks them. It tells the instances which ones to offer, and each asks by itself. They can't stand in for others.
  - `"expose": true` on a `connection` or `key` account also gives its clients every model it has, without a line in `models`. See [All models of an account](#all-models-of-an-account).
  - `name` is for the admin, and `provider` is the one in OpenCode's catalog that describes the models.
- **`clients`**: who may connect, and through which accounts. The file holds only a hash of each key, so it isn't secret.
- **`models`**: the names clients see, in the order of their menu. `sources` are asked in order, skipping accounts the client may not use. `effort` is the thinking time when the person didn't choose one, and `pastLimit` lets the next source stand in also after a used-up limit.
- **`default`**: the model of a new conversation.

`default` and `models` count until the admin saves others in the app. The config and the key files are read again when they change, without a restart. A config with a mistake is reported in the log, and the last good one stays.

The saved settings also hold what single clients may use (`clientAccounts`), so they never give way to the config by accident. When their file breaks or disappears, the last good ones stay until a restart. When the gateway starts with a file it can't read, every client gets `503`. Only the owner gets in, with the settings of the config, and saving in the app replaces the broken file. That also drops the restrictions it held, so set them again.

## All models of an account

```json
"go": { "type": "connection", "integration": "opencode", "provider": "opencode-go", "baseURL": "https://opencode.ai/inference/go/openai/v1", "expose": true }
```

Whoever may use this account, by `clients`, `signedClients` or `clientAccounts`, can then ask it for any of its models by the provider's own ID:

- `GET /v1/accounts/go/models` lists them for OpenCode's `discovery`.
- `POST /v1/accounts/go/responses`, `/chat/completions`, `/images/generations` and `/images/edits` work like the same addresses under `/v1`. Nothing stands in when the account doesn't answer. A ChatGPT account has no `/chat/completions`.

The models are the ones the admin's app offers from this account, so deprecated ones and OpenCode's free ones stay out. For anybody else, and for an account without `expose`, the answer is the same `404` as for a typo.

`GET /v1/home` lists these accounts in `providers`, each with its models, when they are ready. The field is missing when there are none, and always for the owner, whose OpenCode has the real providers.

## Every provider the admin connects

```json
"connectedProviders": { "except": ["groq"] }
```

With this field, each provider connected in this OpenCode is an account for **everyone**, listed and signed clients alike. Its ID is the provider's ID, so a source looks like `anthropic/claude-opus-5-6` or `openrouter/mistralai/mistral-large-4`. It comes when the admin connects it and leaves when they disconnect it, with no change here. `except` leaves out single providers, and `{}` leaves out none. Without the field, only `accounts` count.

A provider that is away for a while keeps its place in the settings. Until it is back, the next source stands in.

These accounts are asked through `@opencode/ai` (or a plugin's own `@opencode/ai` package URL), with the settings, headers and thinking times from OpenCode's catalog. The gateway translates the Responses API into the words of the provider and back: pictures and PDFs, tools, thoughts with their signatures, usage and errors. Image models work too. `/v1/chat/completions` doesn't use these accounts.

Every provider in OpenCode's catalog is discovered except `home`, providers already covered by `accounts`, and providers listed in `connectedProviders.except`. List any provider you do not want to share (such as `claude-agent` or local-only integrations) in `except`. If a provider's package cannot be loaded by `@opencode/ai`, requests to it fail cleanly and fall back to the next source.

## For the admin's app

`POST /api/rpc/gateway/<method>` of this OpenCode, described in [`src/rpc.ts`](src/rpc.ts): `overview`, `save`, `check`, `setKey` and `removeKey`. There are no roles. Whoever can reach this OpenCode is the admin, so don't give its password to anybody else. A key can only be put in, never read back.

## Connecting a client

`GET /v1/home` tells a client everything about the models it can use at the moment: their names, abilities, sources and the default one. The plugin `home-models` in [home-ops](https://github.com/jkaflik/home-ops/tree/main/charts/opencode-agent/files/home-models) turns it into OpenCode's models and follows changes. The instance that runs the gateway can be a client too, with the key from `<stateDirectory>/keys/owner.key`, which opens every account.

Without that plugin, a client can use discovery with fixed names. Put this in the client's global config, because OpenCode also draws images outside a project:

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

The Bun tests run the gateway against a fake Console, a fake ChatGPT and other fake providers. `test/e2e.ts` needs `opencode` in `PATH`. It starts two real OpenCode servers with home directories of their own, one with the plugin and one as a client, and talks through them: discovery, a conversation with an image and a tool call, a provider that the admin connects meanwhile, used-up limits, image generation, a plugin reload and a revoked client.
