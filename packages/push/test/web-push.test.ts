import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto"
import { expect, test } from "bun:test"
import { authorization, createVapid, encrypt, send } from "../src/web-push"

const bytes = (text: string) => Buffer.from(text, "base64url")

test("encrypts like the example in RFC 8291", () => {
  const body = encrypt(
    "When I grow up, I want to be a watermelon",
    {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
    { privateKey: bytes("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: bytes("DGv6ra1nlYgDCS1FRnbzlw") },
  )
  expect(body.toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  )
})

test("signs in at the push service the subscription belongs to", () => {
  const vapid = createVapid()
  const now = Date.UTC(2026, 11, 25)
  const header = authorization(vapid, "https://web.push.apple.com/abc?d=e", "https://chat.example.com", now)
  const [, token, key] = /^vapid t=(\S+), k=(\S+)$/.exec(header)!
  expect(key).toBe(vapid.publicKey)
  const [head, claims, signature] = token.split(".")
  expect(JSON.parse(bytes(head).toString())).toEqual({ typ: "JWT", alg: "ES256" })
  expect(JSON.parse(bytes(claims).toString())).toEqual({
    aud: "https://web.push.apple.com",
    exp: now / 1000 + 43_200,
    sub: "https://chat.example.com",
  })
  const point = bytes(vapid.publicKey)
  const publicKey = createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    },
  })
  const signed = Buffer.from(`${head}.${claims}`)
  expect(verify("sha256", signed, { key: publicKey, dsaEncoding: "ieee-p1363" }, bytes(signature))).toBe(true)
})

/** A browser's side of a subscription. */
function browser() {
  const keys = createECDH("prime256v1")
  keys.generateKeys()
  const auth = randomBytes(16)
  return {
    subscription: {
      endpoint: "https://push.example.com/send/1",
      p256dh: keys.getPublicKey().toString("base64url"),
      auth: auth.toString("base64url"),
    },
    read(body: Buffer) {
      const salt = body.subarray(0, 16)
      const sender = body.subarray(21, 86)
      const derive = (secret: Uint8Array, by: Uint8Array, info: Uint8Array | string, length: number) =>
        Buffer.from(hkdfSync("sha256", secret, by, info, length))
      const info = Buffer.concat([Buffer.from("WebPush: info\0"), keys.getPublicKey(), sender])
      const secret = derive(keys.computeSecret(sender), auth, info, 32)
      const cipher = createDecipheriv(
        "aes-128-gcm",
        derive(secret, salt, "Content-Encoding: aes128gcm\0", 16),
        derive(secret, salt, "Content-Encoding: nonce\0", 12),
      )
      cipher.setAuthTag(body.subarray(-16))
      const plain = Buffer.concat([cipher.update(body.subarray(86, -16)), cipher.final()])
      expect(plain.at(-1)).toBe(2)
      return plain.subarray(0, -1).toString()
    },
  }
}

test("sends a message only the browser can read, and says when nobody is there any more", async () => {
  const { subscription, read } = browser()
  const message = { payload: JSON.stringify({ title: "Zażółć gęślą jaźń" }), ttl: 60, topic: "abc" }
  const calls: { url: string; init: RequestInit }[] = []
  const answer = (status: number) =>
    (async (url: string, init: RequestInit) => {
      calls.push({ url, init })
      return new Response("", { status })
    }) as unknown as typeof fetch
  const vapid = createVapid()

  expect(await send(subscription, message, vapid, "https://a.example", answer(201))).toBe("sent")
  expect(calls[0].url).toBe(subscription.endpoint)
  expect(calls[0].init.headers).toMatchObject({ TTL: "60", Topic: "abc", Urgency: "high" })
  expect(read(calls[0].init.body as Buffer)).toBe(message.payload)

  expect(await send(subscription, message, vapid, "https://a.example", answer(410))).toBe("gone")
  expect(send(subscription, message, vapid, "https://a.example", answer(403))).rejects.toThrow("push.example.com")
})

test("tries again when the push service has a bad moment", async () => {
  let calls = 0
  const flaky = (async () => new Response("", { status: ++calls === 1 ? 503 : 201 })) as unknown as typeof fetch
  const result = await send(browser().subscription, { payload: "{}", ttl: 1, topic: "a" }, createVapid(), "https://a.example", flaky)
  expect(result).toBe("sent")
  expect(calls).toBe(2)
})
