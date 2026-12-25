import { createHash } from "node:crypto"
import type { Plugin } from "@opencode/plugin"
import type { Notice } from "./attention"
import { preview } from "./preview"
import { createVapid, readVapid, send, type Result, type Subscription, type Vapid } from "./web-push"

/** A browser that wants notifications, as the app registered it. */
export type Device = Subscription & {
  page: string
  lang: string
  content: boolean
  texts: { ready: string; failed: string; waiting: string; test: string }
}

type Storage = Plugin.Context["storage"]

const shortHash = (text: string) => createHash("sha256").update(text).digest("base64url").slice(0, 32)
const prefix = "device/"
const keyOf = (endpoint: string) => prefix + shortHash(endpoint)

/** A day, because a phone may be off for the night. */
const ttl = 86_400

/** Browsers that know the format show it by themselves; in others the app's service worker does the same. */
export function payloadOf(device: Device, notice: Pick<Notice, "sessionID" | "kind" | "title" | "text">, count: number) {
  const state = device.texts[notice.kind]
  const title = device.content ? notice.title?.trim() : undefined
  const text = device.content && notice.kind === "ready" && notice.text ? preview(notice.text) : ""
  return JSON.stringify({
    web_push: 8030,
    notification: {
      title: title || state,
      ...(title || text ? { body: text || state } : {}),
      lang: device.lang,
      tag: notice.sessionID,
      navigate: device.page.replace("{sessionID}", notice.sessionID),
    },
    app_badge: count,
  })
}

export type Options = {
  subject: string
  /** The key pair when others send to the same browsers too, as `<public>.<private>`. */
  key?: string
  request?: typeof fetch
}

export function openDevices(storage: Storage, { subject, key, request }: Options) {
  let vapid: Promise<Vapid> | undefined
  const loadVapid = async () => {
    const saved = (await storage.get("vapid")) as Vapid | undefined
    const chosen = key ? readVapid(key) : (saved ?? createVapid())
    if (saved?.publicKey === chosen.publicKey) return chosen
    // Browsers registered with another pair would refuse everything sent with this one.
    if (saved) await Promise.all((await all()).map(device => storage.remove(keyOf(device.endpoint))))
    await storage.set("vapid", chosen)
    return chosen
  }
  const keys = () =>
    (vapid ??= loadVapid().catch(error => {
      vapid = undefined
      throw error
    }))

  const deliver = async (device: Device, payload: string, topic: string): Promise<Result> => {
    const result = await send(device, { payload, ttl, topic: shortHash(topic) }, await keys(), subject, request)
    if (result === "gone") await storage.remove(keyOf(device.endpoint))
    return result
  }

  const all = async () => {
    const devices: Device[] = []
    let after: string | undefined
    do {
      const page = await storage.scan({ prefix, after })
      devices.push(...page.entries.map(entry => entry.value as Device))
      after = page.next
    } while (after)
    return devices
  }

  return {
    publicKey: async () => (await keys()).publicKey,
    add: async (device: Device) => {
      if (new URL(device.endpoint).protocol !== "https:") throw new Error("A push service has an https address")
      await keys()
      await storage.set(keyOf(device.endpoint), device)
    },
    remove: (endpoint: string) => storage.remove(keyOf(endpoint)),
    async test(endpoint: string): Promise<Result> {
      const device = (await storage.get(keyOf(endpoint))) as Device | undefined
      if (!device) return "gone"
      const payload = {
        web_push: 8030,
        notification: { title: device.texts.test, lang: device.lang, tag: "test", navigate: new URL("/", device.page).href },
      }
      return deliver(device, JSON.stringify(payload), "test")
    },
    /** Tells every device. One that doesn't work never keeps the others from hearing about it. */
    async tell(notice: Notice, count: number) {
      const devices = await all()
      await Promise.all(
        devices.map(device =>
          deliver(device, payloadOf(device, notice, count), notice.sessionID).catch(error =>
            console.error("push:", error instanceof Error ? error.message : error),
          ),
        ),
      )
    },
  }
}

export type Devices = ReturnType<typeof openDevices>
