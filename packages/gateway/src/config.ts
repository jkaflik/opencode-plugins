import { createHash, createHmac, timingSafeEqual } from "node:crypto"
import { readFile, stat } from "node:fs/promises"
import { keyFile, type Keys } from "./keys"
import { parseSettings, type Settings } from "./settings"

interface Provider {
  /** What the admin calls it. */
  readonly name: string
  /** The provider in OpenCode's catalog that describes the account's models. */
  readonly provider: string
}

interface Exposable {
  /** Whether clients that may use the account get all its models under their own IDs, without a line in the settings. */
  readonly expose?: boolean
}

/**
 * Where models come from: a sign-in OpenCode keeps, or an OpenAI-compatible API with a key per client or one for all.
 * A `provider` isn't in the config: it is any other one the admin connected in OpenCode.
 * One OpenCode sign-in opens both its paid models and Go, each at its own address.
 * `direct` models need no account. Their provider lets them be used only from OpenCode itself, so the gateway never
 * asks them: it only says which ones an instance should offer.
 */
export type Account = Provider &
  (
    | ({ readonly type: "connection"; readonly integration: "openai" } & Exposable)
    | ({ readonly type: "connection"; readonly integration: "opencode"; readonly baseURL: string } & Exposable)
    | ({ readonly type: "key"; readonly baseURL: string; readonly shared: boolean; readonly key: string } & Exposable)
    | { readonly type: "direct" }
    | { readonly type: "provider"; readonly connected: boolean }
  )

export interface Client {
  readonly name: string
  readonly accounts: ReadonlySet<string>
}

export interface ListedClient extends Client {
  readonly keyHash: Buffer
}

/** Clients that aren't listed: whoever has a key signed with the secret, except the names here. */
export interface SignedClients {
  readonly accounts: ReadonlySet<string>
  readonly except: ReadonlySet<string>
}

export interface Config {
  readonly accounts: ReadonlyMap<string, Account>
  readonly clients: readonly ListedClient[]
  readonly signedClients?: SignedClients
  /** Everyone may use whatever the admin connects in OpenCode, except these providers. */
  readonly connectedProviders?: { readonly except: ReadonlySet<string> }
  /** What counts until the admin sets something else in the app. */
  readonly settings: Settings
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

function exceptions(value: unknown, path: string) {
  const { except = [] } = record(value, path)
  if (!Array.isArray(except) || !except.every(name => typeof name === "string"))
    throw new Error(`${path}.except must be a list of names`)
  return new Set<string>(except)
}

function parseAccount(id: string, value: unknown, path: string): Account {
  const account = record(value, path)
  const text = (field: string, fallback: string) => {
    const found = account[field] ?? fallback
    if (typeof found !== "string" || !found) throw new Error(`${path}.${field} must be text`)
    return found
  }
  const address = () => {
    const url = typeof account.baseURL === "string" ? URL.parse(account.baseURL) : null
    if (url?.protocol !== "https:" && url?.protocol !== "http:") throw new Error(`${path}.baseURL must be an HTTP(S) URL`)
    return { host: url.hostname, baseURL: url.href.replace(/\/+$/, "") }
  }
  const name = text("name", id)
  const { expose = false } = account
  if (typeof expose !== "boolean") throw new Error(`${path}.expose must be true or false`)
  if (account.type === "connection") {
    if (account.integration === "openai")
      return { type: "connection", integration: "openai", name, provider: text("provider", "openai"), expose }
    if (account.integration !== "opencode") throw new Error(`${path}.integration must be "openai" or "opencode"`)
    const { baseURL } = address()
    return { type: "connection", integration: "opencode", baseURL, name, provider: text("provider", "opencode"), expose }
  }
  if (account.type === "direct" && expose) throw new Error(`${path}.expose can't be true: the gateway never asks a "direct" account`)
  if (account.type === "direct") return { type: "direct", name, provider: text("provider", "opencode") }
  if (account.type !== "key") throw new Error(`${path}.type must be "connection", "key" or "direct"`)
  const { host, baseURL } = address()
  if (account.shared !== undefined && typeof account.shared !== "boolean") throw new Error(`${path}.shared must be true or false`)
  const provider = text("provider", host.endsWith("opencode.ai") ? "opencode" : "openai")
  const key = text("key", id)
  if (!NAME.test(key)) throw new Error(`${path}.key may only use letters, digits, "-" and "_"`)
  return { type: "key", baseURL, shared: account.shared ?? false, key, name, provider, expose }
}

/** Reads a whole config or throws with the path of the first problem, so a typo never half-applies. */
export function parseConfig(text: string): Config {
  const root = record(JSON.parse(text), "config")

  const accounts = new Map<string, Account>()
  for (const [name, value] of entries(root.accounts, "accounts")) {
    if (!NAME.test(name)) throw new Error(`accounts.${name} may only use letters, digits, "-" and "_"`)
    accounts.set(name, parseAccount(name, value, `accounts.${name}`))
  }

  const accountSet = (value: unknown, path: string) => {
    const allowed = strings(value, path)
    const unknown = allowed.find(account => !accounts.has(account))
    if (unknown) throw new Error(`${path} names an unknown account: ${unknown}`)
    return new Set(allowed)
  }

  const clients: ListedClient[] = []
  const hashes = new Set<string>()
  for (const [name, value] of entries(root.clients, "clients")) {
    if (!NAME.test(name)) throw new Error(`clients.${name} may only use letters, digits, "-" and "_"`)
    const client = record(value, `clients.${name}`)
    const hash = typeof client.keyHash === "string" ? KEY_HASH.exec(client.keyHash)?.[1] : undefined
    if (!hash) throw new Error(`clients.${name}.keyHash must be "sha256:" and 64 lowercase hex digits`)
    if (hashes.has(hash)) throw new Error(`clients.${name}.keyHash belongs to another client`)
    hashes.add(hash)
    clients.push({ name, keyHash: Buffer.from(hash, "hex"), accounts: accountSet(client.accounts, `clients.${name}.accounts`) })
  }

  let signedClients: SignedClients | undefined
  if (root.signedClients !== undefined) {
    const { accounts: allowed } = record(root.signedClients, "signedClients")
    signedClients = {
      accounts: accountSet(allowed, "signedClients.accounts"),
      except: exceptions(root.signedClients, "signedClients"),
    }
    // Nobody checks the names of these clients for clashes, so they get no key files of their own.
    for (const account of signedClients.accounts) {
      const found = accounts.get(account)!
      if (found.type === "key" && !found.shared) throw new Error(`signedClients.accounts needs "shared": true in ${account}`)
    }
  }

  // "a-b" + "c" and "a" + "b-c" would read the same file, so one client could spend another's key.
  const owners = new Map<string, string>()
  for (const [account, details] of accounts) {
    if (details.type !== "key" || details.shared) continue
    for (const { name } of clients) {
      const file = keyFile(account, name)
      const owner = owners.get(file)
      if (owner) throw new Error(`${owner} and ${account} + ${name} share the key file ${file}; rename one`)
      owners.set(file, `${account} + ${name}`)
    }
  }

  const connectedProviders =
    root.connectedProviders === undefined
      ? undefined
      : { except: exceptions(root.connectedProviders, "connectedProviders") }
  const sources = { accounts, connectedProviders, clients }
  return { accounts, connectedProviders, clients, signedClients, settings: parseSettings(root, sources) }
}

/** The instance the gateway runs in. It may use every account. */
export const OWNER = "owner"

/** The client a bearer key belongs to. Compares against every client, so timing tells nothing about which one. */
export async function findClient(config: Config, keys: Keys, authorization: string | null): Promise<Client | undefined> {
  const key = /^Bearer +(\S+)$/i.exec(authorization ?? "")?.[1]
  if (!key) return undefined
  const hash = createHash("sha256").update(key).digest()
  let found: Client | undefined
  for (const client of config.clients) if (timingSafeEqual(client.keyHash, hash)) found = client
  if (found) return found
  if (await keys.isOwner(key)) return { name: OWNER, accounts: new Set(config.accounts.keys()) }
  return findSigned(config, keys, key)
}

/** Checks a key that says whose it is: a name, a dot and the name's HMAC-SHA256 made with the secret. */
async function findSigned(config: Config, keys: Keys, key: string): Promise<Client | undefined> {
  if (!config.signedClients) return undefined
  const { accounts, except } = config.signedClients
  const [, name, signature] = /^([^.]+)\.([0-9a-f]{64})$/.exec(key) ?? []
  // A listed client has its own key and its own accounts. "owner" is reserved for the local gateway owner.
  if (!name || name === OWNER || !NAME.test(name) || except.has(name) || config.clients.some(client => client.name === name)) return undefined
  const secret = await keys.signingSecret()
  if (!secret) return undefined
  const expected = createHmac("sha256", secret).update(name).digest()
  return timingSafeEqual(expected, Buffer.from(signature, "hex")) ? { name, accounts } : undefined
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
      console.log(`[gateway] config loaded: ${this.current.clients.length} clients, ${this.current.settings.models.length} models`)
    } catch (error) {
      const kept = this.current ? "keeping the previous one" : "no requests are served"
      console.error(`[gateway] config ignored, ${kept}: ${error instanceof Error ? error.message : error}`)
    }
    return this.current
  }
}
