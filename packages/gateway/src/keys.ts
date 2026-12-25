import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { join } from "node:path"
import type { Account } from "./config"

// Checked here, because an invalid header makes fetch throw an error that quotes the key.
const PLAIN = /^[\x21-\x7e]+$/

export const isPlainKey = (key: string) => PLAIN.test(key)

const digest = (key: string) => createHash("sha256").update(key).digest()

/** The file with a client's own key for an account. */
export const keyFile = (account: string, client: string) => `${account}-${client}`

/**
 * The keys, each in a file of its own that is read on every request, so a changed or removed one counts at once.
 * `own` holds those the admin gave in the app and wins over `mounted`, which something else fills in.
 */
export class Keys {
  private owner: Promise<Buffer> | undefined

  constructor(
    private readonly mounted: string,
    private readonly own: string,
  ) {}

  /**
   * The key for an account: the client's own, or everyone's when the account is shared. A name never has a dot, so
   * `<key>.shared` and `clients.secret` can't be somebody's own key.
   */
  async read(name: string, account: Extract<Account, { type: "key" }>, client: string) {
    if (!account.shared) return this.file(this.mounted, keyFile(name, client))
    const file = `${account.key}.shared`
    return (await this.file(this.own, file)) ?? (await this.file(this.mounted, file))
  }

  /** What signs the keys of clients that aren't listed. */
  signingSecret() {
    return this.file(this.mounted, "clients.secret")
  }

  save(key: string, value: string) {
    return this.write(`${key}.shared`, value)
  }

  remove(key: string) {
    return rm(join(this.own, `${key}.shared`), { force: true })
  }

  /** Makes sure that the instance of the admin has its own key, in `owner.key`. */
  prepareOwner() {
    return (this.owner ??= (async () => {
      const known = await this.file(this.own, "owner.key")
      const key = known ?? randomBytes(32).toString("hex")
      if (!known) await this.write("owner.key", key)
      return digest(key)
    })().catch(error => {
      this.owner = undefined
      throw error
    }))
  }

  async isOwner(key: string) {
    const owner = await this.prepareOwner().catch(() => undefined)
    return owner !== undefined && timingSafeEqual(owner, digest(key))
  }

  private async write(file: string, value: string) {
    await mkdir(this.own, { recursive: true, mode: 0o700 })
    const draft = join(this.own, `.${randomUUID()}`)
    await writeFile(draft, value, { mode: 0o600 })
    await rename(draft, join(this.own, file))
  }

  private async file(directory: string, file: string) {
    const key = await readFile(join(directory, file), "utf8").then(
      text => text.trim(),
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") console.error(`[gateway] can't read the key file ${file}: ${error.code}`)
        return ""
      },
    )
    if (!key) return undefined
    if (isPlainKey(key)) return key
    console.error(`[gateway] the key file ${file} holds more than one plain key`)
    return undefined
  }
}
