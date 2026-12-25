import type { Plugin } from "@opencode/plugin"
import type { Account, Client, Config, Model } from "./config"

/** What the list needs from a catalog entry. */
interface Info {
  readonly providerID: string
  readonly id: string
  readonly limit: { readonly context: number; readonly input?: number; readonly output: number }
  readonly capabilities: { readonly tools: boolean; readonly input: readonly string[] }
  readonly variants: readonly { readonly id: string }[]
}

/** The catalog providers that describe an account's models, best first. */
function describedBy(account: Account) {
  if (account.type === "connection") return [account.integration]
  return new URL(account.baseURL).hostname.endsWith("opencode.ai") ? ["opencode", "openai"] : ["openai", "opencode"]
}

/** What this OpenCode knows about models: the ones it offers itself, then the rest of its catalog. */
export async function watchCatalog(ctx: Pick<Plugin.Context, "model">) {
  let all: readonly Info[] = []
  await ctx.model.transform(editor => {
    all = editor.provider.list().flatMap(record => Array.from(record.models.values()))
  })
  return async () => {
    const { data } = await ctx.model.list({ types: ["chat", "image"] })
    return (account: Account, model: string) => {
      const matches = [...data, ...all].filter(info => info.id === model)
      const providers = describedBy(account)
      return providers.flatMap(id => matches.find(info => info.providerID === id) ?? []).at(0) ?? matches.at(0)
    }
  }
}

export type Catalog = Awaited<ReturnType<typeof watchCatalog>>

/** The targets of a model this client may use, in order. */
export function allowedTargets(model: Model, client: Client) {
  return model.targets.filter(target => client.accounts.has(target.account))
}

const common = (lists: readonly (readonly string[])[]) =>
  (lists[0] ?? []).filter(item => lists.every(list => list.includes(item)))

const least = (values: readonly (number | undefined)[]) => {
  const known = values.filter(value => value !== undefined && value > 0) as number[]
  return known.length > 0 ? Math.min(...known) : undefined
}

/**
 * The client's models, as OpenCode's `discovery: { "format": "openrouter" }` reads them. A request may reach any of the
 * targets, so a model promises only what all of them can do.
 */
export async function listModels(config: Config, client: Client, catalog: Catalog) {
  const lookup = await catalog()
  const data = Array.from(config.models.values()).flatMap(model => {
    const targets = allowedTargets(model, client)
    if (targets.length === 0) return []
    const known = targets.flatMap(target => lookup(config.accounts.get(target.account)!, target.model) ?? [])
    const efforts = common(known.map(info => info.variants.map(variant => variant.id)))
    const tools = known.every(info => info.capabilities.tools)
    const parameters = [...(tools ? ["tools"] : []), ...(efforts.length > 0 ? ["reasoning"] : [])]
    // What the catalog doesn't know is left out, and OpenCode assumes its defaults.
    return {
      id: model.id,
      object: "model",
      created: 0,
      owned_by: "gateway",
      name: model.name,
      context_length: least(known.map(info => info.limit.context)),
      max_input_tokens: least(known.map(info => info.limit.input)),
      max_output_tokens: least(known.map(info => info.limit.output)),
      architecture: {
        input_modalities: known.length > 0 ? common(known.map(info => info.capabilities.input)) : undefined,
        output_modalities: [model.type === "image" ? "image" : "text"],
      },
      supported_parameters: known.length > 0 ? parameters : undefined,
      reasoning: efforts.length > 0 ? { supported_efforts: efforts } : undefined,
    }
  })
  return { object: "list", data }
}
