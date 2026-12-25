import { describe, expect, test } from "bun:test"
import { mkdir, symlink } from "node:fs/promises"
import { join } from "node:path"
import { config, harness, logs, SECRETS, start, upstream } from "./harness"

harness()

const ask = { model: "szybki", input: "hi" }
const encoder = new TextEncoder()
const listening = (url: string) =>
  fetch(`${url}/healthz`).then(
    () => true,
    () => false,
  )

describe("one gateway for the whole OpenCode", () => {
  test("it stays off in every other project", async () => {
    const gateway = await start()
    const other = join(gateway.directory, "other")
    await mkdir(other)
    expect(await gateway.setup({ directory: other })).toBeUndefined()
    expect(await gateway.setup({ directory: join(gateway.directory, "missing") })).toBeUndefined()
    expect(await listening(gateway.url)).toBe(false)
  })

  test("a symlink to its directory is the same project", async () => {
    const gateway = await start()
    const link = join(gateway.directory, "link")
    await symlink(gateway.directory, link)
    expect(await gateway.setup({ directory: link })).toBeFunction()
    expect(await listening(gateway.url)).toBe(true)
  })

  test("the environment sets what the options don't", async () => {
    const gateway = await start()
    const { directory, port, configFile, keysDirectory } = gateway.ctx.options
    const environment = {
      GATEWAY_DIRECTORY: directory,
      GATEWAY_PORT: port,
      GATEWAY_HOST: "127.0.0.1",
      GATEWAY_CONFIG_FILE: configFile,
      GATEWAY_KEYS_DIRECTORY: keysDirectory,
    }
    const unset = { directory: undefined, port: undefined, configFile: undefined, keysDirectory: undefined }
    expect(await gateway.setup(unset)).toBeUndefined()
    for (const [name, value] of Object.entries(environment)) process.env[name] = String(value)
    try {
      await gateway.setup(unset)
    } finally {
      for (const name of Object.keys(environment)) delete process.env[name]
    }
    expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
    expect(upstream.calls[0].headers.get("authorization")).toBe(`Bearer ${SECRETS.familyConsole}`)
  })

  test("a wrong port is an error to see, not a gateway that is missing", async () => {
    const gateway = await start()
    for (const port of [0, 70_000, "http"]) await expect(gateway.setup({ port })).rejects.toThrow(/port/)
  })
})

test("a port that something else uses is an error, never shared", async () => {
  const gateway = await start()
  const other = Bun.serve({ hostname: "127.0.0.1", port: gateway.port, reusePort: true, fetch: () => new Response() })
  try {
    await expect(gateway.setup()).rejects.toThrow(/in use/)
  } finally {
    await other.stop(true)
  }
  await gateway.setup()
  expect(await listening(gateway.url)).toBe(true)
})

describe("a reload", () => {
  test("frees the port at once, whichever copy goes first", async () => {
    const gateway = await start()
    for (let round = 0; round < 5; round++) {
      logs.length = 0
      const old = await gateway.setup()
      // OpenCode may start the new copy before it stops the old one, or after.
      const next = await gateway.setup()
      expect(logs.filter(line => line.includes("listening on"))).toHaveLength(1)
      await old!()
      expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
      await next!()
      expect(await listening(gateway.url)).toBe(false)
    }
  })

  test("the newest copy answers", async () => {
    const gateway = await start()
    await gateway.setup()
    const file = join(gateway.directory, "newer.json")
    await Bun.write(file, JSON.stringify({ ...config(), models: [{ id: "nowy", sources: ["console/new"] }] }))
    const newest = await gateway.setup({ configFile: file })
    expect((await gateway.send("family", "/v1/responses", { ...ask, model: "nowy" })).status).toBe(200)
    await newest!()
    expect((await gateway.send("family", "/v1/responses", ask)).status).toBe(200)
  })

  test("lets an answer that is still streaming finish", async () => {
    const gateway = await start()
    const stop = await gateway.setup()
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const body = new ReadableStream<Uint8Array>({ start: value => void (controller = value) })
    upstream.reply = () => new Response(body, { headers: { "content-type": "text/event-stream" } })
    controller.enqueue(encoder.encode("data: 1\n\n"))
    const reader = (await gateway.send("family", "/v1/responses", ask)).body!.getReader()
    const next = async () => new TextDecoder().decode((await reader.read()).value)
    expect(await next()).toBe("data: 1\n\n")

    await stop!()
    expect(await listening(gateway.url)).toBe(false)
    await gateway.setup()
    expect(await listening(gateway.url)).toBe(true)

    controller.enqueue(encoder.encode("data: 2\n\n"))
    expect(await next()).toBe("data: 2\n\n")
    controller.close()
    expect((await reader.read()).done).toBe(true)
  })
})
