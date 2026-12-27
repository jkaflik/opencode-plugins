import { createHash, randomUUID } from "node:crypto"
import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import type { Config } from "./config"
import { object } from "./json"

/** From the shortest thinking to the longest. */
export const EFFORTS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const
export type Effort = (typeof EFFORTS)[number]

export const isEffort = (value: unknown): value is Effort => EFFORTS.includes(value as Effort)

/** One model of one account. */
export interface Source {
  readonly account: string
  readonly model: string
}

export const nameOf = (source: Source) => `${source.account}/${source.model}`

/** A name people see, and the models that answer under it: the first one does, and the next ones stand in for it. */
export interface Model {
  readonly id: string
  readonly name: string
  readonly type: "chat" | "image"
  readonly sources: readonly Source[]
  /** How long it thinks unless the person chose. */
  readonly effort?: Effort
  /** Whether the next source is asked also after a used-up limit. It may cost money. */
  readonly pastLimit: boolean
}

export interface Settings {
  /** The model of a new conversation. */
  readonly default?: string
  readonly models: readonly Model[]
  /** Per-client allowed account overrides (e.g. for bots). Unlisted clients use their default config accounts. */
  readonly clientAccounts?: Readonly<Record<string, readonly string[]>>
}

export const settingsToJson = (settings: Settings) => ({
  default: settings.default,
  models: settings.models.map(model => ({ ...model, sources: model.sources.map(nameOf) })),
  ...(settings.clientAccounts && Object.keys(settings.clientAccounts).length > 0
    ? { clientAccounts: settings.clientAccounts }
    : {}),
})

export type SettingsJson = ReturnType<typeof settingsToJson>

/** Changes with the settings, so a page that shows older ones can't overwrite newer ones. */
export const versionOf = (settings: Settings) =>
  createHash("sha256").update(JSON.stringify(settingsToJson(settings))).digest("hex").slice(0, 16)

function idFor(name: string, taken: ReadonlySet<string>) {
  // "ł" is a letter of its own, so taking the accents off doesn't change it.
  const plain = name.toLowerCase().replaceAll("ł", "l").normalize("NFD").replace(/\p{M}/gu, "")
  const base = plain.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "model"
  let id = base
  for (let number = 2; taken.has(id); number++) id = `${base}-${number}`
  return id
}

type Accounts = Pick<Config, "accounts" | "connectedProviders"> & {
  readonly clients?: Config["clients"]
}

function parseSources(value: unknown, path: string, { accounts, connectedProviders }: Accounts, forgiving: boolean) {
  if (!Array.isArray(value)) throw new Error(`${path} must be a list`)
  const sources = value.flatMap((item): Source[] => {
    const slash = typeof item === "string" ? item.indexOf("/") : -1
    if (slash < 1 || slash === item.length - 1) throw new Error(`${path} must look like "account/model"`)
    const source = { account: item.slice(0, slash), model: item.slice(slash + 1) }
    // A connected provider may be away for a while, and nobody can tell it from a typo then.
    if (accounts.has(source.account) || connectedProviders) return [source]
    if (forgiving) return []
    throw new Error(`${path} names an unknown account: ${source.account}`)
  })
  if (new Set(sources.map(nameOf)).size < sources.length) throw new Error(`${path} names a model twice`)
  const direct = sources.filter(source => accounts.get(source.account)?.type === "direct")
  if (direct.length > 0 && direct.length < sources.length)
    throw new Error(`${path} mixes models that need no account with others`)
  return sources
}

/**
 * Reads the settings or throws with the path of the first problem. `forgiving` is for ones saved earlier: a model of
 * an account that is gone since then doesn't take the rest with it.
 */
export function parseSettings(
  value: unknown,
  accounts: Accounts,
  { forgiving = false } = {},
): Settings {
  const root = object(value)
  if (!Array.isArray(root.models)) throw new Error("models must be a list")
  const items = root.models.map(object)
  const ids = new Set(items.map(item => item.id).filter((id): id is string => typeof id === "string" && id !== ""))
  const seen = new Set<string>()
  const names = new Set<string>()
  const models = items.map((item, index): Model => {
    const path = `models.${item.id || index}`
    const { id: given, type = "chat", effort, pastLimit = false } = item
    const label = item.name ?? given
    const name = typeof label === "string" ? label.trim() : undefined
    if (!name || name.length > 40) throw new Error(`${path}.name must have 1 to 40 characters`)
    if (names.has(name.toLowerCase())) throw new Error(`${path}.name belongs to another model`)
    names.add(name.toLowerCase())
    if (given !== undefined && (typeof given !== "string" || given.includes("/")))
      throw new Error(`${path}.id must be a name without "/"`)
    const id = given || idFor(name, ids)
    ids.add(id)
    if (seen.has(id)) throw new Error(`${path} is there twice`)
    seen.add(id)
    if (type !== "chat" && type !== "image") throw new Error(`${path}.type must be "chat" or "image"`)
    if (effort !== undefined && !isEffort(effort)) throw new Error(`${path}.effort must be one of ${EFFORTS.join(", ")}`)
    if (typeof pastLimit !== "boolean") throw new Error(`${path}.pastLimit must be true or false`)
    const sources = parseSources(item.sources, `${path}.sources`, accounts, forgiving)
    return { id, name, type, sources, effort, pastLimit }
  })
  const chosen = root.default
  const clientAccounts = parseClientAccounts(root.clientAccounts, accounts, forgiving)
  if (chosen !== undefined && !models.some(model => model.id === chosen && model.type === "chat")) {
    if (!forgiving) throw new Error("default must be the ID of a chat model")
    return { models, ...(clientAccounts ? { clientAccounts } : {}) }
  }
  return { default: chosen as string | undefined, models, ...(clientAccounts ? { clientAccounts } : {}) }
}

const CLIENT_NAME = /^[a-z0-9][a-z0-9_-]*$/i

function parseClientAccounts(
  value: unknown,
  { accounts, connectedProviders, clients }: Accounts,
  forgiving: boolean,
): Readonly<Record<string, readonly string[]>> | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("clientAccounts must be an object")
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  const listed = new Set(clients?.map(client => client.name))
  const parsed: Record<string, readonly string[]> = {}
  for (const [name, list] of entries) {
    if (!CLIENT_NAME.test(name)) throw new Error(`clientAccounts.${name} may only use letters, digits, "-" and "_"`)
    if (name === "owner") throw new Error("clientAccounts cannot override owner")
    if (!Array.isArray(list) || !list.every(item => typeof item === "string"))
      throw new Error(`clientAccounts.${name} must be a list of account names`)
    const allowed: string[] = []
    for (const account of list) {
      const found = accounts.get(account)
      if (found) {
        // Signed clients have no per-client key files, so non-shared key accounts are only for listed clients.
        if (found.type === "key" && !found.shared && !listed.has(name)) {
          if (forgiving) continue
          throw new Error(`clientAccounts.${name} needs "shared": true in ${account}`)
        }
        if (!allowed.includes(account)) allowed.push(account)
      } else if (connectedProviders) {
        if (!allowed.includes(account)) allowed.push(account)
      } else if (!forgiving) {
        throw new Error(`clientAccounts.${name} names an unknown account: ${account}`)
      }
    }
    parsed[name] = allowed
  }
  return parsed
}

const imagesOf = (settings: Settings) =>
  settings.models.flatMap(model => (model.type === "image" ? model.id : [])).sort().join()

export class Changed extends Error {}

/** There are saved settings, but nobody can tell what they say, so nobody knows whom they restrict either. */
export class Unreadable extends Error {}

/** What the admin set in the app. Until then the settings of the config file count. */
export class SettingsFile {
  private last: Promise<unknown> = Promise.resolve()
  private lastGood: Settings | undefined

  constructor(private readonly path: string) {}

  /**
   * The saved settings. When the file breaks or disappears, the last good ones stay, with their restrictions. Without
   * any it throws `Unreadable`, because the settings of the config file could open what the admin closed.
   */
  async read(config: Config): Promise<Settings> {
    let text: string
    try {
      text = await readFile(this.path, "utf8")
    } catch (error) {
      const { code } = error as NodeJS.ErrnoException
      if (code === "ENOENT" && !this.lastGood) return config.settings
      return this.keep(config, `can't read the settings: ${code}`)
    }
    try {
      return (this.lastGood = parseSettings(JSON.parse(text), config, { forgiving: true }))
    } catch (error) {
      return this.keep(config, `saved settings ignored: ${error instanceof Error ? error.message : error}`)
    }
  }

  /** The same for the owner only, who has to get in to repair them: the settings of the config file stand in. */
  async readAsOwner(config: Config): Promise<Settings> {
    return this.read(config).catch(error => {
      if (error instanceof Unreadable) return config.settings
      throw error
    })
  }

  private keep(config: Config, problem: string) {
    console.error(`[gateway] ${problem}`)
    if (!this.lastGood) throw new Unreadable(problem)
    // The config may have lost an account since then.
    return parseSettings(settingsToJson(this.lastGood), config, { forgiving: true })
  }

  /** Saves the settings made from the ones with this version, one after another. */
  save(config: Config, version: string, value: unknown) {
    const work = this.last.then(async () => {
      const current = await this.readAsOwner(config)
      if (versionOf(current) !== version) throw new Changed("Somebody saved other settings in the meantime")
      const next = parseSettings(value, config)
      // Instances draw with the model of this ID, which is in their own config.
      if (imagesOf(next) !== imagesOf(current)) throw new Error("Image models can't be added or removed")
      await mkdir(dirname(this.path), { recursive: true })
      const draft = `${this.path}.${randomUUID()}`
      await writeFile(draft, JSON.stringify(settingsToJson(next), undefined, 2))
      await rename(draft, this.path)
      this.lastGood = next
      return next
    })
    this.last = work.catch(() => {})
    return work
  }
}
