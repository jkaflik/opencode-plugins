import { createHash, timingSafeEqual } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { join } from "node:path"

/** Where models come from: a sign-in OpenCode keeps, or an OpenAI-compatible API with a separate key per client. */
export type Account =
  | { readonly type: "connection"; readonly integration: "openai" }
  | { readonly type: "key"; readonly baseURL: string }

export interface Client {
  readonly name: string
  readonly keyHash: Buffer
  readonly accounts: ReadonlySet<string>
}

export interface Target {
  readonly account: string
  readonly model: string
}

export interface Model {
  readonly id: string
  readonly name: string
  readonly type: "chat" | "image"
  readonly targets: readonly Target[]
}

export interface Config {
  readonly accounts: ReadonlyMap<string, Account>
  readonly clients: readonly Client[]
  readonly models: ReadonlyMap<string, Model>
}

// Account and client names form a key's file name, so they can't hold a path.
const NAME = /^[a-z0-9][a-z0-9_-]*$/i
const KEY_HASH = /^sha256:([0-9a-f]{64})$/

function entries(value: unknown, path: string) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${path} must be an object`)
  return Object.entries(value as Record<string, unknown>)
}

function record(value: unknown, path: string) {
  return Object.fromEntries(entries(value, path))
}

function strings(value: unknown, path: string) {
  if (!Array.isArray(value) || value.length === 0 || !value.every(item => typeof item === "string"))
    throw new Error(`${path} must be a list of names`)
  return value as string[]
}

function parseAccount(value: unknown, path: string): Account {
  const account = record(value, path)
  if (account.type === "connection") {
    if (account.integration !== "openai") throw new Error(`${path}.integration must be "openai"`)
    return { type: "connection", integration: "openai" }
  }
  if (account.type !== "key") throw new Error(`${path}.type must be "connection" or "key"`)
  const url = typeof account.baseURL === "string" ? URL.parse(account.baseURL) : null
  if (url?.protocol !== "https:" && url?.protocol !== "http:") throw new Error(`${path}.baseURL must be an HTTP(S) URL`)
  return { type: "key", baseURL: url.href.replace(/\/+$/, "") }
}

/** Reads a whole config or throws with the path of the first problem, so a typo never half-applies. */
export function parseConfig(text: string): Config {
  const root = record(JSON.parse(text), "config")

  const accounts = new Map<string, Account>()
  for (const [name, value] of entries(root.accounts, "accounts")) {
    if (!NAME.test(name)) throw new Error(`accounts.${name} may only use letters, digits, "-" and "_"`)
    accounts.set(name, parseAccount(value, `accounts.${name}`))
  }

  const clients: Client[] = []
  const hashes = new Set<string>()
  for (const [name, value] of entries(root.clients, "clients")) {
    if (!NAME.test(name)) throw new Error(`clients.${name} may only use letters, digits, "-" and "_"`)
    const client = record(value, `clients.${name}`)
    const hash = typeof client.keyHash === "string" ? KEY_HASH.exec(client.keyHash)?.[1] : undefined
    if (!hash) throw new Error(`clients.${name}.keyHash must be "sha256:" and 64 lowercase hex digits`)
    if (hashes.has(hash)) throw new Error(`clients.${name}.keyHash belongs to another client`)
    hashes.add(hash)
    const allowed = strings(client.accounts, `clients.${name}.accounts`)
    const unknown = allowed.find(account => !accounts.has(account))
    if (unknown) throw new Error(`clients.${name}.accounts names an unknown account: ${unknown}`)
    clients.push({ name, keyHash: Buffer.from(hash, "hex"), accounts: new Set(allowed) })
  }

  // "a-b" + "c" and "a" + "b-c" would read the same file, so one client could spend another's key.
  const owners = new Map<string, string>()
  for (const [account, { type }] of accounts) {
    if (type !== "key") continue
    for (const { name } of clients) {
      const file = keyFile(account, name)
      const owner = owners.get(file)
      if (owner) throw new Error(`${owner} and ${account} + ${name} share the key file ${file}; rename one`)
      owners.set(file, `${account} + ${name}`)
    }
  }

  const models = new Map<string, Model>()
  for (const [id, value] of entries(root.models, "models")) {
    const path = `models.${id}`
    if (!id || id.includes("/")) throw new Error(`${path} must be a name without "/"`)
    const model = record(value, path)
    if (model.name !== undefined && typeof model.name !== "string") throw new Error(`${path}.name must be text`)
    if (model.type !== undefined && model.type !== "chat" && model.type !== "image")
      throw new Error(`${path}.type must be "chat" or "image"`)
    const targets = strings(model.targets, `${path}.targets`).map((target): Target => {
      const slash = target.indexOf("/")
      const account = target.slice(0, slash)
      if (slash < 1 || slash === target.length - 1) throw new Error(`${path}.targets must look like "account/model"`)
      if (!accounts.has(account)) throw new Error(`${path}.targets names an unknown account: ${account}`)
      return { account, model: target.slice(slash + 1) }
    })
    models.set(id, { id, name: model.name ?? id, type: model.type ?? "chat", targets })
  }

  return { accounts, clients, models }
}

/** The client a bearer key belongs to. Compares against every client, so timing tells nothing about which one. */
export function findClient(config: Config, authorization: string | null) {
  const key = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1]
  if (!key) return undefined
  const hash = createHash("sha256").update(key).digest()
  let found: Client | undefined
  for (const client of config.clients) if (timingSafeEqual(client.keyHash, hash)) found = client
  return found
}

/** The config file, read again whenever it changes. An invalid one keeps the last good config and is logged once. */
export class ConfigFile {
  private stamp: string | undefined
  private current: Config | undefined
  private loading: Promise<Config | undefined> | undefined

  constructor(private readonly path: string) {}

  read() {
    return (this.loading ??= this.load().finally(() => {
      this.loading = undefined
    }))
  }

  private async load() {
    // Kubernetes swaps a mounted ConfigMap by symlink, which changes the inode even when size and time agree.
    const stamp = await stat(this.path).then(
      file => `${file.ino}:${file.mtimeMs}:${file.size}`,
      () => "missing",
    )
    if (stamp === this.stamp) return this.current
    this.stamp = stamp
    try {
      this.current = parseConfig(await readFile(this.path, "utf8"))
      console.log(`[gateway] config loaded: ${this.current.clients.length} clients, ${this.current.models.size} models`)
    } catch (error) {
      const kept = this.current ? "keeping the previous one" : "no requests are served"
      console.error(`[gateway] config ignored, ${kept}: ${error instanceof Error ? error.message : error}`)
    }
    return this.current
  }
}

function keyFile(account: string, client: string) {
  return `${account}-${client}`
}

/** The client's own key for an account, read on every request, so a changed or removed file counts at once. */
export async function readKey(directory: string, account: string, client: string) {
  const file = keyFile(account, client)
  const key = await readFile(join(directory, file), "utf8").then(
    text => text.trim(),
    (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") console.error(`[gateway] can't read the key file ${file}: ${error.code}`)
      return ""
    },
  )
  if (!key) return undefined
  // Checked here, because an invalid header makes fetch throw an error that quotes the key.
  if (/^[\x21-\x7e]+$/.test(key)) return key
  console.error(`[gateway] the key file ${file} holds more than one plain key`)
  return undefined
}
