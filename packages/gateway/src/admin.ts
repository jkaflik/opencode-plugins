import type { Plugin } from "@opencode/plugin"
import { checkSource } from "./ask"
import type { Client, Config } from "./config"
import type { Gateway } from "./handler"
import { isPlainKey } from "./keys"
import { isReady, listOffers } from "./models"
import { refusals } from "./refusal"
import { Admin } from "./rpc"
import { Changed, settingsToJson, versionOf, type Settings } from "./settings"

/** OpenCode refuses an answer with a field that is there but undefined. */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value))

const shown = (settings: Settings) => ({ version: versionOf(settings), settings: settingsToJson(settings) })

/** Tells the `home-models` plugin of this very process, so the admin sees a change at once. The others ask by themselves. */
function refreshOwn() {
  const own = (globalThis as { [key: symbol]: { refresh?: () => unknown } | undefined })[Symbol.for("home-models")]
  void own?.refresh?.()
}

/** Everything the admin's page does. */
export function registerAdmin(ctx: Plugin.Context, gateway: Gateway) {
  const current = async () => {
    const config = await gateway.config.read()
    if (!config) throw new Error("The gateway has no valid config")
    return config
  }
  const owner = (config: Config): Client => ({ name: "owner", accounts: new Set(config.accounts.keys()) })

  /** The accounts that use this shared key. */
  const usersOf = (config: Config, key: string) => {
    const users = Array.from(config.accounts).filter(([, account]) => account.type === "key" && account.shared && account.key === key)
    if (users.length === 0) throw new Error("No account uses this key")
    return users
  }
  const changed = (users: ReturnType<typeof usersOf>) => {
    gateway.health.forget(source => users.some(([name]) => source.startsWith(`${name}/`)))
    refreshOwn()
  }

  return ctx.rpc.register(Admin, {
    async overview() {
      const config = await current()
      const [settings, catalog] = await Promise.all([gateway.settings.read(config), gateway.openCatalog()])
      const accounts = await Promise.all(
        Array.from(config.accounts, async ([id, account]) => ({
          id,
          name: account.name,
          provider: account.provider,
          kind: account.type,
          family: config.signedClients?.accounts.has(id) ?? false,
          ready: await isReady(gateway, id, account, "owner"),
          key: account.type === "key" && account.shared ? account.key : undefined,
        })),
      )
      return plain({
        ...shown(settings),
        accounts,
        offers: listOffers(config, settings, catalog),
        health: gateway.health.all(),
      })
    },

    async save(input, { error }) {
      const { version, settings } = input as { version: string; settings: unknown }
      const config = await current()
      try {
        const saved = await gateway.settings.save(config, version, settings)
        refreshOwn()
        return plain(shown(saved))
      } catch (failure) {
        const message = failure instanceof Error ? failure.message : String(failure)
        return error(failure instanceof Changed ? "changed" : "invalid", message, { message })
      }
    },

    async check(input) {
      const config = await current()
      const { source: name } = input as { source: string }
      const settings = await gateway.settings.read(config)
      const catalog = await gateway.openCatalog()
      const offer = listOffers(config, settings, catalog).find(({ source }) => source === name)
      if (offer?.type !== "chat") throw new Error("Only a chat model can be asked for a word")
      const account = config.accounts.get(offer.account)!
      if (account.type !== "direct") return plain(await checkSource(gateway, offer, { config, catalog, client: owner(config) }))
      const started = performance.now()
      const model = { providerID: account.provider, id: offer.model }
      const health = await ctx.experimental.generate.text({ model, prompt: "Napisz jedno słowo: działa" }).then(
        () => gateway.health.note(offer, { ms: Math.round(performance.now() - started) }),
        (failure: unknown) => {
          const message = failure instanceof Error ? failure.message : String(failure)
          return gateway.health.note(offer, /limit|429/i.test(message) ? refusals.freeLimit() : refusals.unreachable())
        },
      )
      return plain(health)
    },

    async setKey(input) {
      const { key, value } = input as { key: string; value: string }
      const config = await current()
      const users = usersOf(config, key)
      const trimmed = value.trim()
      if (!isPlainKey(trimmed)) return { accepted: false }
      const [, account] = users[0]
      if (account.type !== "key") throw new Error("Only an API has a key")
      // A model that can't exist costs nothing, and a provider looks at the key first.
      const response = await fetch(`${account.baseURL}/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${trimmed}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gateway-key-check", input: "." }),
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      }).catch(() => undefined)
      if (!response || response.status >= 500) throw new Error("The provider doesn't answer")
      if (response.status === 401 || response.status === 403) return { accepted: false }
      await gateway.keys.save(key, trimmed)
      changed(users)
      return { accepted: true }
    },

    async removeKey(input) {
      const { key } = input as { key: string }
      const users = usersOf(await current(), key)
      await gateway.keys.remove(key)
      changed(users)
      return {}
    },
  })
}
