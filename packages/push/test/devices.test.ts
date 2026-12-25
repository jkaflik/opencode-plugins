import { expect, test } from "bun:test"
import type { Plugin } from "@opencode/plugin"
import { openDevices, payloadOf, type Device } from "../src/devices"
import { createVapid, readVapid } from "../src/web-push"

function memory() {
  const values = new Map<string, unknown>()
  const storage = {
    get: async (key: string) => values.get(key),
    set: async (key: string, value: unknown) => void values.set(key, value),
    remove: async (key: string) => void values.delete(key),
    scan: async ({ prefix }: { prefix: string }) => ({
      entries: [...values].filter(([key]) => key.startsWith(prefix)).map(([key, value]) => ({ key, value })),
    }),
  } as Plugin.Context["storage"]
  return { values, storage }
}

const device = (name: string, change: Partial<Device> = {}): Device => ({
  endpoint: `https://push.example.com/${name}`,
  p256dh: createVapid().publicKey,
  auth: "BTBZMqHH6r4Tts7J_aSIgg",
  page: "https://chat.example.com/c/{sessionID}",
  lang: "pl",
  content: true,
  texts: { ready: "Odpowiedź jest gotowa", failed: "Nie udało się", waiting: "Czekam", test: "Działa" },
  ...change,
})

test("shows the content only when the person wants it", () => {
  const notice = { sessionID: "ses_1", kind: "ready", title: "Prezent", text: "**Rower** będzie" } as const
  expect(JSON.parse(payloadOf(device("a"), notice, 2))).toEqual({
    web_push: 8030,
    notification: {
      title: "Prezent",
      body: "Rower będzie",
      lang: "pl",
      tag: "ses_1",
      navigate: "https://chat.example.com/c/ses_1",
    },
    app_badge: 2,
  })
  const quiet = payloadOf(device("a", { content: false }), notice, 1)
  expect(quiet).not.toContain("Prezent")
  expect(quiet).not.toContain("Rower")
  expect(JSON.parse(quiet).notification.title).toBe("Odpowiedź jest gotowa")
  const waiting = JSON.parse(payloadOf(device("a"), { ...notice, kind: "waiting" }, 1)).notification
  expect(waiting).toMatchObject({ title: "Prezent", body: "Czekam" })
})

test("keeps one key, tells every device and forgets the ones that are gone", async () => {
  const { storage, values } = memory()
  const asked: string[] = []
  const devices = openDevices(storage, { subject: "https://a.example", request: (async (url: string) => {
    asked.push(url)
    return new Response("", { status: url.endsWith("gone") ? 410 : url.endsWith("broken") ? 400 : 201 })
  }) as unknown as typeof fetch })
  const [one, two] = await Promise.all([devices.publicKey(), devices.publicKey()])
  expect(one).toBe(two)
  expect(await openDevices(storage, { subject: "https://a.example" }).publicKey()).toBe(one)

  for (const name of ["phone", "gone", "broken"]) await devices.add(device(name))
  await devices.add(device("phone", { lang: "en" }))
  await devices.tell({ sessionID: "ses_1", kind: "ready" }, 1)
  expect(asked.sort()).toEqual(["broken", "gone", "phone"].map(name => `https://push.example.com/${name}`))
  expect([...values.keys()].filter(key => key.startsWith("device/"))).toHaveLength(2)
  expect(await devices.test("https://push.example.com/phone")).toBe("sent")
  expect(await devices.test("https://push.example.com/gone")).toBe("gone")
  expect(() => devices.add(device("a", { endpoint: "http://10.0.0.1/" }))).toThrow()
})

test("takes a key shared with another sender, and forgets browsers registered with the old one", async () => {
  const { storage, values } = memory()
  await openDevices(storage, { subject: "https://a.example" }).add(device("old"))
  const { publicKey, privateKey } = createVapid()
  const devices = openDevices(storage, { subject: "https://a.example", key: `${publicKey}.${privateKey}` })
  await devices.add(device("new"))
  expect(await devices.publicKey()).toBe(publicKey)
  expect([...values.keys()].filter(key => key.startsWith("device/"))).toHaveLength(1)
  expect(() => readVapid(`${createVapid().publicKey}.${privateKey}`)).toThrow("don't match")
  expect(() => readVapid("nonsense")).toThrow("P-256")
})
