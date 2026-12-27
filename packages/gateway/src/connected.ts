import { AI, type ImageModel, type LanguageModel } from "@opencode/ai"
import type { Plugin } from "@opencode/plugin"
import type { Account, Config } from "./config"
import { merge, object, type Json } from "./json"
import type { Catalog, Info } from "./models"
import { refusals } from "./refusal"
import type { Settings } from "./settings"

// The admin connects a provider in OpenCode, and it becomes an account here without a line in the config.

/** The config with an account for each provider that OpenCode offers and no listed account covers. */
export function withConnected(config: Config, settings: Settings, catalog: Catalog): Config {
  const except = config.connectedProviders?.except
  if (!except) return config
  const accounts = new Map(config.accounts)
  const covered = new Set(Array.from(accounts.values(), account => account.provider))
  const add = (id: string, connected: boolean) => {
    if (accounts.has(id)) return
    accounts.set(id, { type: "provider", provider: id, name: catalog.providers.get(id)?.name ?? id, connected })
  }
  for (const info of catalog.own)
    if (info.providerID !== "home" && !covered.has(info.providerID) && !except.has(info.providerID)) add(info.providerID, true)
  // One that is away keeps its place, so what the admin chose from it waits until it is back.
  for (const { sources } of settings.models) for (const { account } of sources) add(account, false)
  return { ...config, accounts }
}

/** Asks providers. OpenCode has its own limits on how long it waits, and a redirect would carry the key elsewhere. */
export const client = AI.make({
  fetch: Object.assign(
    (input: string | URL | Request, init?: RequestInit) =>
      fetch(input, { ...init, redirect: "error", timeout: false } as BunFetchRequestInit),
    { preconnect: fetch.preconnect },
  ),
})

/** Settings that OpenCode reads itself. Any other goes to the provider. */
const OWN_SETTINGS = [
  "timeout",
  "headerTimeout",
  "chunkTimeout",
  "compaction",
  "cache",
  "transport",
  "encoding",
  "tls",
  "name",
  "includeUsage",
]
const KEYS = ["accessToken", "apiKey", "authToken", "gatewayApiKey"]

const without = (value: Json, names: readonly string[]) =>
  Object.fromEntries(Object.entries(value).filter(([name]) => !names.includes(name)))

/** What the provider's sign-in or key becomes in the settings of its package, as in OpenCode's own `model-resolver.ts`. */
async function keyFor(
  ctx: Pick<Plugin.Context, "integration">,
  account: Account,
  provider: ReturnType<Catalog["providers"]["get"]>,
  info: Info,
  allSettings: Json,
): Promise<Json> {
  const connection = await ctx.integration.connection.active(provider?.integrationID ?? account.provider)
  const configured = KEYS.some(name => allSettings[name])
  // A server at home may need no key at all.
  if (!connection) return configured || provider?.activation !== "enabled" ? {} : { apiKey: false }
  const credential = await ctx.integration.connection.resolve(connection).catch((error: unknown) => {
    console.error(`[gateway] the ${account.provider} sign-in can't be renewed: ${error instanceof Error ? error.name : "failed"}`)
    throw refusals.connectionExpired(account.name)
  })
  if (credential?.type === "key") return { apiKey: credential.key }
  if (credential?.type === "external") return configured ? {} : { apiKey: false }
  if (credential?.type !== "oauth") throw refusals.notConnected(account.name)
  return { [info.package?.startsWith("@opencode/ai/providers/anthropic") ? "authToken" : "apiKey"]: credential.access }
}

/** Marks for the prompt cache go where a host that isn't the model's maker takes them. */
const CACHE_TARGETS = { anthropic: ["tools", "system", "messages"], alibaba: ["system", "messages"] }

function capabilitiesOf(built: LanguageModel, info: Info): LanguageModel["capabilities"] {
  const {
    cacheFormat,
    streamUsage,
    supportsEffortUpdates,
    supportsPromptCacheKey,
    supportsSystemUpdates,
    supportsThinkingBlockBinding,
  } = object(info.compatibility)
  const known = (value: Json) => Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
  const cache = known({
    affinity: supportsPromptCacheKey,
    explicit: cacheFormat && { targets: CACHE_TARGETS[cacheFormat === "alibaba" ? "alibaba" : "anthropic"] },
  })
  return merge(built.capabilities as Json, {
    ...known({ temperature: info.capabilities.temperature, streamUsage, systemUpdates: supportsSystemUpdates }),
    reasoning: known({ updates: supportsEffortUpdates, blockBinding: supportsThinkingBlockBinding }),
    ...(Object.keys(cache).length > 0 ? { cache } : {}),
  })
}

/** The model as OpenCode would ask it, thinking as long as the variant with this ID does. */
export async function modelOf(
  ctx: Pick<Plugin.Context, "integration">,
  catalog: Catalog,
  account: Account,
  info: Info,
  effort: unknown,
): Promise<LanguageModel | ImageModel> {
  const variant = info.variants.find(({ id }) => id === effort)
  const all = merge(info.settings, variant?.settings)
  const key = await keyFor(ctx, account, catalog.providers.get(account.provider), info, all)
  const settings = without(all, [...OWN_SETTINGS, "extraBody", ...(Object.keys(key).length > 0 ? KEYS : [])])
  if (typeof settings.baseURL === "string")
    settings.baseURL = settings.baseURL.replace(/\$\{([^}]+)\}/g, (text, name) => process.env[name] ?? text)
  if (settings.apiKey === "") delete settings.apiKey
  if (!info.package) throw refusals.unknownModel()
  let loaded: { model?: unknown }
  try {
    loaded = (await import(info.package)) as { model?: unknown }
  } catch (error) {
    console.error(`[gateway] can't load provider package ${info.package}: ${error instanceof Error ? error.message : error}`)
    throw refusals.unreachable()
  }
  if (typeof loaded.model !== "function") throw refusals.unreachable()
  const model = loaded.model as (id: string, settings: Json) => LanguageModel | ImageModel
  const built = model(info.modelID ?? info.id, {
    ...settings,
    ...(info.canonical ? { provider: info.canonical } : {}),
    ...key,
    headers: { ...info.headers, ...variant?.headers },
    body: merge(merge(object(all.extraBody), info.body), variant?.body),
  })
  if (built.kind !== "language") return built
  return {
    ...built,
    provider: (info.canonical ?? info.providerID) as LanguageModel["provider"],
    capabilities: capabilitiesOf(built, info),
    compatibility: { ...built.compatibility, ...info.compatibility },
  }
}
