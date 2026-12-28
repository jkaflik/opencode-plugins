import type { Plugin } from "@opencode/plugin"
import { OWNER, type Account, type Client, type Config } from "./config"
import type { Json } from "./json"
import type { Keys } from "./keys"
import { providersName } from "./own"
import { isEffort, nameOf, versionOf, type Effort, type Model, type Settings, type Source } from "./settings"

/** What a model or one of its thinking times adds to a request. */
interface Overlay {
  readonly settings?: Json
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: Json
}

/** What the gateway needs from a catalog entry. */
export interface Info extends Overlay {
  readonly providerID: string
  readonly id: string
  /** What the provider calls it. "gpt-6.2-sol-fast" is "gpt-6.2-sol" with a faster `service_tier` in `body`. */
  readonly modelID?: string
  /** Whose model it is, when a shop sells it under its own ID. */
  readonly canonical?: string
  /** The part of `@opencode/ai` that speaks to it. */
  readonly package?: string
  readonly compatibility?: Json
  readonly name?: string
  readonly type?: string
  readonly status?: string
  readonly limit: { readonly context: number; readonly input?: number; readonly output: number }
  readonly capabilities: { readonly tools: boolean; readonly input: readonly string[]; readonly temperature?: boolean }
  readonly variants: readonly ({ readonly id: string } & Overlay)[]
  readonly cost?: readonly { readonly input: number; readonly output: number }[]
}

interface Provider {
  readonly name: string
  readonly integrationID?: string
  readonly activation?: string
}

/** What this OpenCode knows about models: the ones it offers itself, then the rest of its catalog. */
export async function watchCatalog(ctx: Pick<Plugin.Context, "model">) {
  let all: readonly Info[] = []
  let providers: ReadonlyMap<string, Provider> = new Map()
  await ctx.model.transform(editor => {
    const records = editor.provider.list()
    all = records.flatMap(record => Array.from(record.models.values()))
    providers = new Map(records.map(({ provider }) => [provider.id, provider]))
  })
  return async () => {
    const { data } = await ctx.model.list({ types: ["chat", "image"] })
    const own: readonly Info[] = data
    const everything = [...own, ...all]
    return {
      own,
      everything,
      providers,
      /** The entry of the account's own provider, or else of any that has a model with this ID. */
      find(account: Account, model: string) {
        const matches = everything.filter(info => info.id === model)
        return matches.find(info => info.providerID === account.provider) ?? matches.at(0)
      },
    }
  }
}

export type OpenCatalog = Awaited<ReturnType<typeof watchCatalog>>
export type Catalog = Awaited<ReturnType<OpenCatalog>>

/** Whether this client may use an account. Per-client overrides in settings win over defaults, except for owner. */
const mayUse = (config: Config, client: Client, account: string, settings?: Settings) => {
  const override = client.name !== OWNER ? settings?.clientAccounts?.[client.name] : undefined
  if (override !== undefined) return override.includes(account)
  return client.accounts.has(account) || config.accounts.get(account)?.type === "provider"
}

/** The sources of a model this client may use, in order. */
export function allowedSources(config: Config, model: Model, client: Client, settings?: Settings) {
  return model.sources.filter(source => mayUse(config, client, source.account, settings))
}

const isFree = ({ cost }: Info) => cost !== undefined && cost.length > 0 && cost.every(({ input, output }) => !input && !output)
const answers = (info: Info) => (info.type ?? "chat") === "chat" && info.capabilities.tools && info.status !== "deprecated"
const draws = (info: Info) => info.type === "image" && info.status !== "deprecated"

/** The models an account can be asked for, as far as the catalog knows. */
function modelsOf(account: Account, { own, everything }: Catalog) {
  const theirs = (list: readonly Info[]) => list.filter(info => info.providerID === account.provider)
  switch (account.type) {
    // What a sign-in gives is only known from the models OpenCode itself offers with it. The free ones are `direct`,
    // or learn from conversations.
    case "connection":
      return account.integration === "openai"
        ? [...theirs(own).filter(answers), ...theirs(everything).filter(draws)]
        : theirs(own).filter(info => draws(info) || (answers(info) && !isFree(info)))
    case "provider":
      return account.connected ? theirs(own).filter(info => draws(info) || answers(info)) : []
    case "direct":
      return theirs(everything).filter(info => answers(info) && isFree(info))
    case "key":
      return theirs(everything).filter(info => draws(info) || (answers(info) && !(account.provider === "opencode" && isFree(info))))
  }
}

/** The models of an account with `expose`, each once: the catalog may hold one twice, and OpenCode's own entry comes first. */
export function exposedModels(account: Account, catalog: Catalog) {
  const models = new Map<string, Info>()
  for (const info of modelsOf(account, catalog)) if (!models.has(info.id)) models.set(info.id, info)
  return Array.from(models.values())
}

/** The account with this name, if this client may ask it for any of its models. */
export function exposedAccount(config: Config, name: string, client: Client, settings: Settings) {
  const account = config.accounts.get(name)
  if (!account || account.type === "direct" || account.type === "provider" || !account.expose) return undefined
  return mayUse(config, client, name, settings) ? account : undefined
}

export interface Offer {
  readonly source: string
  readonly account: string
  readonly model: string
  readonly name: string
  readonly type: "chat" | "image"
  readonly images: boolean
  readonly context?: number
  readonly efforts: readonly Effort[]
}

const effortsOf = (info: Info | undefined) => (info?.variants ?? []).map(({ id }) => id).filter(isEffort)

/** Everything that can be a source, with the present ones even if the catalog can't tell whether they still are. */
export function listOffers(config: Config, settings: Settings, catalog: Catalog): Offer[] {
  const offers = new Map<string, Offer>()
  const add = (source: Source, type: "chat" | "image", info: Info | undefined) => {
    const name = nameOf(source)
    if (offers.has(name)) return
    const isDirect = config.accounts.get(source.account)?.type === "direct"
    offers.set(name, {
      source: name,
      ...source,
      name: (isDirect ? providersName(source.model) : undefined) ?? info?.name ?? source.model,
      type,
      images: info?.capabilities.input.includes("image") ?? false,
      context: info?.limit.context || undefined,
      efforts: effortsOf(info),
    })
  }
  for (const [account, details] of config.accounts)
    for (const info of modelsOf(details, catalog)) add({ account, model: info.id }, info.type === "image" ? "image" : "chat", info)
  for (const model of settings.models)
    for (const source of model.sources) {
      const account = config.accounts.get(source.account)!
      // What isn't among the models of a connected provider is gone.
      if (account.type !== "provider" || !account.connected) add(source, model.type, catalog.find(account, source.model))
    }
  return Array.from(offers.values())
}

/** Whether an account could answer now: it is signed in, or there is a key. */
export async function isReady(
  { ctx, keys }: { readonly ctx: Pick<Plugin.Context, "integration">; readonly keys: Keys },
  name: string,
  account: Account,
  client: string,
) {
  if (account.type === "direct") return true
  if (account.type === "provider") return account.connected
  if (account.type === "key") return (await keys.read(name, account, client)) !== undefined
  return (await ctx.integration.connection.active(account.integration).catch(() => undefined)) !== undefined
}

const common = (lists: readonly (readonly string[])[]) =>
  (lists[0] ?? []).filter(item => lists.every(list => list.includes(item)))

const least = (values: readonly (number | undefined)[]) => {
  const known = values.filter(value => value !== undefined && value > 0) as number[]
  return known.length > 0 ? Math.min(...known) : undefined
}

// The rest never gets through the Responses API.
const READABLE = ["text", "image", "pdf"]

/**
 * What a model can do for this client. Each source has to be able to go on with a conversation, so the smallest limits
 * count. A file goes to the sources that read it, and an effort is fitted to each, so for these one is enough.
 */
function abilities(config: Config, sources: readonly Source[], catalog: Catalog) {
  const known = sources.flatMap(source => catalog.find(config.accounts.get(source.account)!, source.model) ?? [])
  if (known.length === 0) return undefined
  const input = new Set(known.flatMap(info => info.capabilities.input))
  return {
    context: least(known.map(info => info.limit.context)),
    input: least(known.map(info => info.limit.input)),
    output: least(known.map(info => info.limit.output)),
    reads: READABLE.filter(kind => input.has(kind)),
    tools: known.every(info => info.capabilities.tools),
    efforts: known[0].variants.map(variant => variant.id),
  }
}

const typeOf = (info: Info): Model["type"] => (info.type === "image" ? "image" : "chat")

/** One model, as OpenCode's `discovery: { "format": "openrouter" }` reads it. */
function listed({ id, name, type }: Pick<Model, "id" | "name" | "type">, can: ReturnType<typeof abilities>) {
  const parameters = can && [...(can.tools ? ["tools"] : []), ...(can.efforts.length > 0 ? ["reasoning"] : [])]
  // What the catalog doesn't know is left out, and OpenCode assumes its defaults.
  return {
    id,
    object: "model",
    created: 0,
    owned_by: "gateway",
    name,
    context_length: can?.context,
    max_input_tokens: can?.input,
    max_output_tokens: can?.output,
    architecture: { input_modalities: can?.reads, output_modalities: [type === "image" ? "image" : "text"] },
    supported_parameters: parameters,
    reasoning: can && can.efforts.length > 0 ? { supported_efforts: can.efforts } : undefined,
  }
}

/** The client's models from the settings. */
export function listModels(config: Config, settings: Settings, client: Client, catalog: Catalog) {
  const data = settings.models.flatMap(model => {
    const sources = allowedSources(config, model, client, settings).filter(source => config.accounts.get(source.account)!.type !== "direct")
    if (sources.length === 0) return []
    return listed(model, abilities(config, sources, catalog))
  })
  return { object: "list", data }
}

/** Every model of an exposed account with what it can do. */
const describeExposed = (config: Config, name: string, account: Account, catalog: Catalog) =>
  exposedModels(account, catalog).map(info => ({
    id: info.id,
    name: info.name ?? info.id,
    type: typeOf(info),
    can: abilities(config, [{ account: name, model: info.id }], catalog),
  }))

/** The models of one exposed account, or undefined when this client can't ask it for them. */
export function listAccountModels(config: Config, accountName: string, client: Client, catalog: Catalog, settings: Settings) {
  const account = exposedAccount(config, accountName, client, settings)
  if (!account) return undefined
  return { object: "list", data: describeExposed(config, accountName, account, catalog).map(model => listed(model, model.can)) }
}

/**
 * Everything the `home-models` plugin of an instance needs: the models this client can really use now, in the order of
 * the menu, and which one a new conversation starts with. `direct` ones come as a list to take the first existing from.
 * `providers` are the exposed accounts with all their models. It is missing when there are none.
 */
export async function homeOf(
  config: Config,
  settings: Settings,
  client: Client,
  catalog: Catalog,
  ready: (account: string) => Promise<boolean>,
) {
  const accounts = new Map<string, boolean>()
  for (const account of config.accounts.keys()) accounts.set(account, await ready(account))
  const models = settings.models.flatMap(model => {
    const sources = allowedSources(config, model, client, settings).filter(source => accounts.get(source.account))
    if (sources.length === 0) return []
    const can = abilities(config, sources, catalog)
    return {
      id: model.id,
      name: model.name,
      type: model.type,
      direct: config.accounts.get(sources[0].account)!.type === "direct",
      sources: sources.map(({ account, model }) => ({ providerID: config.accounts.get(account)!.provider, id: model })),
      can,
    }
  })
  const chats = models.filter(model => model.type === "chat")
  // The owner's instance has the real providers, and these would take their place and send it back to itself.
  const exposed = client.name === OWNER ? [] : Array.from(config.accounts.keys()).filter(name => accounts.get(name))
  const providers = exposed.flatMap(name => {
    const account = exposedAccount(config, name, client, settings)
    const models = account ? describeExposed(config, name, account, catalog) : []
    return account && models.length > 0 ? { account: name, id: account.provider, name: account.name, models } : []
  })
  return {
    version: versionOf(settings),
    default: (chats.find(model => model.id === settings.default) ?? chats.at(0))?.id,
    models,
    ...(providers.length > 0 ? { providers } : {}),
  }
}
