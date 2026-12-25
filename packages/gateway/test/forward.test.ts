import { describe, expect, test } from "bun:test"
import { config, CODEX, CONSOLE, failure, harness, logs, refused, SECRETS, sse, started, until, upstream } from "./harness"

harness()

const ask = { model: "szybki", input: SECRETS.text, stream: true }
const encoder = new TextEncoder()

/** An answer whose pieces the test sends one by one. */
function live() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start: value => void (controller = value) })
  return {
    response: () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
    send: (text: string) => controller.enqueue(encoder.encode(text)),
    close: () => controller.close(),
  }
}

describe("sources are tried in order", () => {
  test("the next one answers after a network failure or a 5xx", async () => {
    const gateway = await started()
    upstream.reply = call => (call.url.startsWith(CODEX) ? failure(503, { error: { message: "busy" } }) : sse({ ok: 1 }))
    const response = await gateway.send("admin", "/v1/responses", ask)
    expect(await response.text()).toBe('data: {"ok":1}\n\n')
    expect(upstream.calls.map(call => [call.url, call.json.model])).toEqual([
      [`${CODEX}/responses`, "gpt-fast"],
      [`${CONSOLE}/responses`, "gpt-fast"],
    ])
    expect(upstream.calls[1].headers.get("authorization")).toBe(`Bearer ${SECRETS.adminConsole}`)
    expect(logs.at(-1)).toMatch(
      /^\[gateway\] client=admin endpoint=responses model=szybki source=console\/gpt-fast failed=chatgpt:503 status=200 ms=\d+$/,
    )

    upstream.down.add("chatgpt.com")
    expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(200)
    expect(upstream.hosts().slice(2)).toEqual(["console.test"])
    await until(() => logs.at(-1)!.includes("failed=chatgpt:ConnectionRefused"))
  })

  test("a redirect counts as a failure and never carries the key along", async () => {
    const gateway = await started()
    upstream.reply = call =>
      call.url.startsWith(CODEX)
        ? new Response(null, { status: 307, headers: { location: "/elsewhere" } })
        : sse({ ok: 1 })
    expect(await (await gateway.send("admin", "/v1/responses", ask)).text()).toContain("ok")
    // Following it would show up here as a second call with the same headers.
    expect(upstream.hosts()).toEqual(["chatgpt.com", "console.test"])
  })

  test("any other answer is final and reaches the client as it came", async () => {
    const gateway = await started()
    const body = { error: { message: "Your input exceeds the context window", code: "context_length_exceeded" } }
    for (const status of [400, 408, 409, 422]) {
      upstream.reply = () => failure(status, body, { "retry-after": "7", "set-cookie": "a=b", "x-request-id": "req_1" })
      const response = await gateway.send("admin", "/v1/responses", ask)
      expect(response.status).toBe(status)
      expect(await response.json()).toEqual(body)
      expect(response.headers.get("retry-after")).toBe("7")
      expect(response.headers.get("x-request-id")).toBe("req_1")
      expect(response.headers.get("set-cookie")).toBeNull()
    }
    expect(new Set(upstream.hosts())).toEqual(new Set(["chatgpt.com"]))
  })

  test("the last one's 5xx reaches the client, and silence from all is a 502 it may retry", async () => {
    const gateway = await started()
    upstream.reply = () => failure(500, { error: { message: "broken" } })
    const response = await gateway.send("admin", "/v1/responses", ask)
    expect(response.status).toBe(500)
    expect(await response.json()).toEqual({ error: { message: "broken" } })
    expect(upstream.hosts()).toEqual(["chatgpt.com", "console.test"])

    upstream.down.add("chatgpt.com").add("console.test")
    const silence = await gateway.send("admin", "/v1/responses", ask)
    const { retry } = await refused(silence, 502, "upstream_unreachable", /^Modele chwilowo nie odpowiadają\./)
    expect(retry).toBe(true)
  })
})

describe("streams", () => {
  test("events pass byte for byte, as soon as each one is whole", async () => {
    const gateway = await started()
    const source = live()
    upstream.reply = source.response
    source.send('event: response.created\ndata: {"n":1}\n\n')
    const reader = (await gateway.send("family", "/v1/responses", ask)).body!.getReader()
    const next = async () => new TextDecoder().decode((await reader.read()).value)
    expect(await next()).toBe('event: response.created\ndata: {"n":1}\n\n')
    source.send(": ping\r\n\r\ndata: {\"text\":\"zażó")
    expect(await next()).toBe(": ping\r\n\r\n")
    source.send('łć"}\n\n')
    expect(await next()).toBe('data: {"text":"zażółć"}\n\n')
    source.send("data: [DONE]")
    source.close()
    expect(await next()).toBe("data: [DONE]")
    expect((await reader.read()).done).toBe(true)
  })

  test("the client leaving ends the request upstream", async () => {
    const gateway = await started()
    const source = live()
    upstream.reply = source.response
    source.send("data: 1\n\n")
    const leave = new AbortController()
    const response = await gateway.send("family", "/v1/responses", ask, { signal: leave.signal })
    await response.body!.getReader().read()
    expect(upstream.calls[0].signal.aborted).toBe(false)
    leave.abort()
    await until(() => upstream.calls[0].signal.aborted)
    await until(() => logs.some(line => line.includes("closed=client")))
  })

  test("leaving before the first byte ends it too, and no other source is tried", async () => {
    const gateway = await started()
    upstream.reply = () => new Promise(() => {})
    const leave = new AbortController()
    const response = gateway.send("admin", "/v1/responses", ask, { signal: leave.signal }).catch(() => "left")
    await until(() => upstream.calls.length === 1)
    leave.abort()
    expect(await response).toBe("left")
    await until(() => upstream.calls[0].signal.aborted && logs.some(line => line.includes("closed=client")))
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
  })

  test("an upstream that breaks off breaks off the client's stream", async () => {
    const gateway = await started()
    upstream.reply = () =>
      new Response(
        new ReadableStream({
          async pull(controller) {
            controller.enqueue(encoder.encode("data: 1\n\n"))
            await Bun.sleep(20)
            controller.error(new Error("gone"))
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const response = await gateway.send("family", "/v1/responses", ask)
    await expect(response.text()).rejects.toThrow()
    await until(() => logs.some(line => line.includes("closed=upstream")))
  })

  test("the log has the token counts and the price", async () => {
    const gateway = await started()
    const usage = {
      input_tokens: 1200,
      input_tokens_details: { cached_tokens: 1000 },
      output_tokens: 34,
      output_tokens_details: { reasoning_tokens: 5 },
      total_tokens: 1234,
      cost: 0.0021,
    }
    const output = [{ type: "message", content: [{ text: `{"usage":{"input_tokens":1}} ${SECRETS.text}` }] }]
    upstream.reply = () => sse({ type: "response.completed", response: { output, usage } })
    await (await gateway.send("family", "/v1/responses", ask)).text()
    expect(logs.at(-1)).toContain("input=1200 cached=1000 output=34 cost=0.0021 status=200")
  })
})

describe("requests keep their format", () => {
  test("only the model's name changes on the way to an account with a key", async () => {
    const gateway = await started()
    const body = {
      ...ask,
      max_output_tokens: 900,
      store: true,
      tools: [{ type: "function", name: "read", parameters: { type: "object" } }],
      reasoning: { effort: "high", summary: "auto" },
      unknown_field: [1, { a: null }],
    }
    const headers = { "x-opencode-session": "ses_affinity", "x-opencode-session-id": "ses_1", accept: "text/event-stream" }
    await (await gateway.send("family", "/v1/responses", body, { headers })).text()
    const [call] = upstream.calls
    expect(call.json).toEqual({ ...body, model: "gpt-fast" })
    expect(call.headers.get("x-opencode-session")).toBe("ses_affinity")
    expect(call.headers.get("accept")).toBe("text/event-stream")
    expect(call.headers.get("content-encoding")).toBeNull()
  })

  test("chat completions only go to accounts with a key", async () => {
    const gateway = await started()
    const answer = { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }
    upstream.reply = () => Response.json(answer)
    const body = { model: "szybki", messages: [{ role: "user", content: SECRETS.text }] }
    expect(await (await gateway.send("admin", "/v1/chat/completions", body)).json()).toEqual(answer)
    expect(upstream.calls.map(call => call.url)).toEqual([`${CONSOLE}/chat/completions`])
    expect(logs.at(-1)).toContain("input=3 output=1 status=200")

    const refusal = await gateway.send("admin", "/v1/chat/completions", { ...body, model: "prywatny" })
    await refused(refusal, 404, "model_not_found", /model/)
    expect(upstream.calls).toHaveLength(1)
  })

  test("a body that isn't JSON is refused, and so is one over 40 MiB", async () => {
    const gateway = await started()
    for (const body of ["{", "", "null", "[]", '"szybki"']) {
      const response = await fetch(`${gateway.url}/v1/responses`, {
        method: "POST",
        headers: { authorization: `Bearer ${SECRETS.family}` },
        body,
      })
      expect([400, 404]).toContain(response.status)
    }

    const input = "x".repeat(40 * 1024 * 1024)
    const response = await gateway.send("family", "/v1/responses", { ...ask, input })
    const { retry } = await refused(response, 413, "request_too_large", /za duża/)
    expect(retry).toBe(false)
    expect(upstream.calls).toHaveLength(0)

    const fits = input.slice(1024)
    expect((await gateway.send("family", "/v1/responses", { ...ask, input: fits })).status).toBe(200)
    expect(upstream.calls[0].json.input).toHaveLength(fits.length)
  })
})

describe("images", () => {
  const images = { data: [{ b64_json: "aGk=" }], usage: { input_tokens: 5, output_tokens: 6 } }

  test("a generation goes to either kind of account, without a field GPT Image refuses", async () => {
    const gateway = await started()
    upstream.reply = () => Response.json(images)
    const body = { model: "obrazki", prompt: SECRETS.text, n: 1, size: "1024x1024", response_format: "b64_json" }
    for (const client of ["family", "admin"] as const)
      expect(await (await gateway.send(client, "/v1/images/generations", body)).json()).toEqual(images)
    const { response_format, ...sent } = body
    // Only the ChatGPT backend needs the shape in words.
    const words = `${body.prompt} Generate the image with a width of 1254 pixels and a height of 1254 pixels (1:1 aspect ratio).`
    expect(upstream.calls.map(call => [call.url, call.json])).toEqual([
      [`${CONSOLE}/images/generations`, { ...sent, model: "gpt-image-2" }],
      [`${CODEX}/images/generations`, { ...sent, prompt: words, model: "gpt-image-2" }],
    ])
  })

  const edit = () => {
    const form = new FormData()
    form.set("model", "obrazki")
    form.set("prompt", "7")
    form.set("n", "2")
    form.set("size", "auto")
    form.set("stream", "false")
    form.set("response_format", "b64_json")
    form.append("image[]", new File(["first"], "a.png", { type: "image/png" }))
    form.append("image[]", new File(["second"], "b.webp", { type: "image/webp" }))
    form.append("mask", new File(["mask"], "mask.png", { type: "image/png" }))
    return form
  }

  test("an edit stays a form for an account with a key", async () => {
    const gateway = await started()
    upstream.reply = () => Response.json(images)
    expect((await gateway.send("family", "/v1/images/edits", edit())).status).toBe(200)
    const [call] = upstream.calls
    const form = await call.form()
    expect(call.url).toBe(`${CONSOLE}/images/edits`)
    expect(form.get("model")).toBe("gpt-image-2")
    expect(form.get("prompt")).toBe("7")
    expect(form.has("response_format")).toBe(false)
    const files = form.getAll("image[]") as File[]
    expect(await Promise.all(files.map(file => file.text()))).toEqual(["first", "second"])
    expect(files.map(file => [file.name, file.type])).toEqual([
      ["a.png", "image/png"],
      ["b.webp", "image/webp"],
    ])
  })

  test("the Codex backend gets an edit as JSON", async () => {
    const gateway = await started()
    upstream.reply = () => Response.json(images)
    expect((await gateway.send("admin", "/v1/images/edits", edit())).status).toBe(200)
    const [call] = upstream.calls
    expect(call.url).toBe(`${CODEX}/images/edits`)
    expect(call.json).toEqual({
      model: "gpt-image-2",
      prompt: "7",
      n: 2,
      size: "auto",
      stream: false,
      images: [
        { image_url: `data:image/png;base64,${btoa("first")}` },
        { image_url: `data:image/webp;base64,${btoa("second")}` },
      ],
      mask: { image_url: `data:image/png;base64,${btoa("mask")}` },
    })
  })

  test("a chat model draws nothing and an image model doesn't chat", async () => {
    const gateway = await started()
    const draw = await gateway.send("admin", "/v1/images/generations", { model: "szybki", prompt: "x" })
    await refused(draw, 404, "model_not_found", /model/)
    const chat = await gateway.send("admin", "/v1/responses", { ...ask, model: "obrazki" })
    await refused(chat, 404, "model_not_found", /model/)
    expect(upstream.calls).toHaveLength(0)
  })
})

describe("the model list", () => {
  const info = (id: string, more: object) => ({
    providerID: "openai",
    id,
    limit: { context: 400_000, input: 272_000, output: 128_000 },
    capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
    variants: [{ id: "low" }, { id: "high" }, { id: "max" }],
    ...more,
  })
  const list = async (gateway: Awaited<ReturnType<typeof started>>, client: "family" | "admin") => {
    const response = await gateway.send(client, "/v1/models")
    return ((await response.json()) as { data: Record<string, unknown>[] }).data
  }

  test("describes a model by its smallest limits and by all that its sources read", async () => {
    const settings = config()
    settings.models = [{ id: "szybki", name: "Szybki", sources: ["chatgpt/gpt-fast", "console/gpt-small"] }]
    const gateway = await started(settings)
    gateway.catalog.available = [
      info("gpt-fast", {}),
      info("gpt-small", {
        limit: { context: 200_000, output: 32_000 },
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        variants: [{ id: "low" }, { id: "high" }],
      }),
    ]
    expect(await list(gateway, "admin")).toEqual([
      {
        id: "szybki",
        object: "model",
        created: 0,
        owned_by: "gateway",
        name: "Szybki",
        context_length: 200_000,
        max_input_tokens: 272_000,
        max_output_tokens: 32_000,
        architecture: { input_modalities: ["text", "image", "pdf"], output_modalities: ["text"] },
        supported_parameters: ["tools", "reasoning"],
        reasoning: { supported_efforts: ["low", "high", "max"] },
      },
    ])
    const [own] = await list(gateway, "family")
    expect(own).toMatchObject({ context_length: 200_000, max_output_tokens: 32_000 })
    expect(own).not.toHaveProperty("max_input_tokens")
  })

  test("prefers the entry of the account's own provider", async () => {
    const gateway = await started()
    const limit = (context: number) => ({ limit: { context, output: 1000 } })
    gateway.catalog.available = [
      { ...info("gpt-fast", limit(1)), providerID: "other" },
      { ...info("gpt-fast", limit(2)), providerID: "openai" },
    ]
    expect((await list(gateway, "family"))[0].context_length).toBe(2)
  })

  test("leaves out what the catalog doesn't know", async () => {
    const [model, image] = await list(await started(), "family")
    expect(model).toEqual({
      id: "szybki",
      object: "model",
      created: 0,
      owned_by: "gateway",
      name: "Szybki",
      architecture: { output_modalities: ["text"] },
    })
    expect(image.architecture).toEqual({ output_modalities: ["image"] })
  })
})
