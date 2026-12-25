import { createCipheriv, createECDH, createPrivateKey, generateKeyPairSync, hkdfSync, randomBytes, sign } from "node:crypto"

/** The key pair push services know this server by. A subscription works only with the pair it was made for. */
export type Vapid = { publicKey: string; privateKey: string }

export type Subscription = { endpoint: string; p256dh: string; auth: string }

export type Message = {
  payload: string
  /** Seconds a push service keeps the message for a device that is off. */
  ttl: number
  /** A newer message on the same topic replaces one that still waits for the device. */
  topic: string
}

const base64url = (data: Uint8Array | string) => Buffer.from(data).toString("base64url")
const bytes = (text: string) => Buffer.from(text, "base64url")

export function createVapid(): Vapid {
  const { x, y, d } = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ format: "jwk" })
  return { publicKey: base64url(Buffer.concat([Buffer.of(4), bytes(x!), bytes(y!)])), privateKey: d! }
}

/** Reads a key pair written as `<public>.<private>`, both base64url. */
export function readVapid(text: string): Vapid {
  const [publicKey = "", privateKey = ""] = text.trim().split(".")
  const pair = createECDH("prime256v1")
  try {
    pair.setPrivateKey(bytes(privateKey))
  } catch {
    throw new Error("The push key isn't a P-256 key pair")
  }
  if (!pair.getPublicKey().equals(bytes(publicKey))) throw new Error("The two parts of the push key don't match")
  return { publicKey, privateKey }
}

/** Proves to the push service who sends (RFC 8292). `subject` says where to reach the sender. */
export function authorization({ publicKey, privateKey }: Vapid, endpoint: string, subject: string, now = Date.now()) {
  const point = bytes(publicKey)
  const key = createPrivateKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      d: privateKey,
      x: base64url(point.subarray(1, 33)),
      y: base64url(point.subarray(33)),
    },
  })
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject }
  const unsigned = [{ typ: "JWT", alg: "ES256" }, claims].map(part => base64url(JSON.stringify(part))).join(".")
  const signature = sign("sha256", Buffer.from(unsigned), { key, dsaEncoding: "ieee-p1363" })
  return `vapid t=${unsigned}.${base64url(signature)}, k=${publicKey}`
}

const derive = (secret: Uint8Array, salt: Uint8Array, info: Uint8Array | string, length: number) =>
  Buffer.from(hkdfSync("sha256", secret, salt, info, length))

/** Encrypts a payload so that only the browser that subscribed can read it (RFC 8291), in one record. */
export function encrypt(
  payload: string,
  { p256dh, auth }: Pick<Subscription, "p256dh" | "auth">,
  { privateKey, salt }: { privateKey?: Uint8Array; salt: Uint8Array } = { salt: randomBytes(16) },
) {
  const sender = createECDH("prime256v1")
  if (privateKey) sender.setPrivateKey(privateKey)
  else sender.generateKeys()
  const senderKey = sender.getPublicKey()
  const receiverKey = bytes(p256dh)
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), receiverKey, senderKey])
  const secret = derive(sender.computeSecret(receiverKey), bytes(auth), info, 32)
  const key = derive(secret, salt, "Content-Encoding: aes128gcm\0", 16)
  const nonce = derive(secret, salt, "Content-Encoding: nonce\0", 12)
  const cipher = createCipheriv("aes-128-gcm", key, nonce)
  // The 2 marks the last record.
  const encrypted = Buffer.concat([cipher.update(payload), cipher.update(Buffer.of(2)), cipher.final()])
  const recordSize = Buffer.alloc(4)
  recordSize.writeUInt32BE(4096)
  return Buffer.concat([salt, recordSize, Buffer.of(senderKey.length), senderKey, encrypted, cipher.getAuthTag()])
}

/** `gone` means that the person took the permission back or removed the app, so the subscription is of no use. */
export type Result = "sent" | "gone"

const waits = [1_000, 5_000]

export async function send(
  subscription: Subscription,
  { payload, ttl, topic }: Message,
  vapid: Vapid,
  subject: string,
  request: typeof fetch = fetch,
): Promise<Result> {
  for (let attempt = 0; ; attempt++) {
    const response = await request(subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: authorization(vapid, subscription.endpoint, subject),
        "Content-Encoding": "aes128gcm",
        // Safari shows such a message by itself, without waking any code of the app.
        "Content-Type": "application/notification+json",
        TTL: String(ttl),
        Topic: topic,
        Urgency: "high",
      },
      body: encrypt(payload, subscription),
      signal: AbortSignal.timeout(15_000),
    }).catch((error: unknown) => error as Error)
    if (response instanceof Response) {
      if (response.ok) return "sent"
      if (response.status === 404 || response.status === 410) return "gone"
    }
    const passing = !(response instanceof Response) || response.status === 429 || response.status >= 500
    if (!passing || attempt === waits.length) {
      const reason =
        response instanceof Response ? `${response.status} ${(await response.text()).slice(0, 200)}` : response.message
      throw new Error(`${new URL(subscription.endpoint).hostname} refused a notification: ${reason}`)
    }
    await new Promise(resolve => setTimeout(resolve, waits[attempt]))
  }
}
