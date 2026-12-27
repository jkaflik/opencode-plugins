import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { type Credential, config, failure, harness, refused, SECRETS, started, upstream, until } from "./harness"

harness()

type Json = Record<string, any>

const model = (providerID: string, id: string, entry: string, rest: Json = {}) => ({
  providerID,
  id,
  modelID: id,
  name: id,
  package: `@opencode/ai/providers/${entry}`,
  status: "active",
  limit: { context: 200_000, output: 8000 },
  capabilities: { tools: true, input: ["text", "image", "pdf"], output: ["text"] },
  variants: [],
  cost: [{ input: 1, output: 1 }],
  ...rest,
})

const CLAUDE = model("anthropic", "claude", "anthropic", {
  variants: [{ id: "high", settings: { thinking: { type: "enabled", budgetTokens: 2000 } } }],
})
const GEMINI = model("google", "gemini", "google", {
  variants: [{ id: "low", settings: { thinkingConfig: { thinkingLevel: "low", includeThoughts: true } } }],
})
// What OpenCode uses for a Gemini key today. The one above is for older models and other hosts.
const INTERACTIONS = model("google", "gemini-new", "google/interactions", {
  variants: [{ id: "low", settings: { thinkingLevel: "low", thinkingSummaries: "auto" } }],
})
const SHOP = model("shop", "maker/clever", "openai-compatible", {
  settings: { baseURL: "https://shop.test/v1" },
  variants: [{ id: "medium", settings: { reasoningEffort: "medium" } }],
})
const PAINTER = model("google", "painter", "google/images", { type: "image", capabilities: { tools: false, input: ["text"] } })
const ALL = [CLAUDE, GEMINI, INTERACTIONS, SHOP, PAINTER]
const key = { credential: { type: "key", key: SECRETS.provider } as Credential, connected: true }

/** A gateway whose admin connected three providers, with a name for each of their models. */
async function connected(change: Json = {}) {
  const { models, ...rest } = config()
  const gateway = await started({
    ...rest,
    connectedProviders: {},
    models: [
      { id: "claude", name: "Claude", sources: ["anthropic/claude"] },
      { id: "gemini", name: "Gemini", sources: ["google/gemini"] },
      { id: "gemini-new", name: "Gemini New", sources: ["google/gemini-new"] },
      { id: "shop", name: "Shop", sources: ["shop/maker/clever"] },
      { id: "spare", name: "Spare", sources: ["anthropic/claude", "shop/maker/clever"] },
      { id: "obrazki", name: "Obrazki", type: "image", sources: ["google/painter"] },
    ],
    ...change,
  } as ReturnType<typeof config>)
  gateway.catalog.available = ALL
  for (const id of ["anthropic", "google", "shop"]) gateway.signIns[id] = { ...key }
  const ask = async (name: string, body: Json) => {
    const headers = { "x-opencode-session": "ses_one" }
    return gateway.send("family", "/v1/responses", { model: name, stream: true, ...body }, { headers })
  }
  return { ...gateway, ask }
}

/** An event stream in the words of a provider. */
const stream = (...events: (Json | string)[]) =>
  new Response(
    events
      .map(event => `${typeof event === "object" && event.type ? `event: ${event.type}\n` : ""}data: ${typeof event === "string" ? event : JSON.stringify(event)}\n\n`)
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  )

async function read(response: Response) {
  const events = Array.from((await response.text()).matchAll(/^data: (.*)$/gm), match => JSON.parse(match[1]) as Json)
  const last = events.at(-1)!
  const joined = (type: string) => events.filter(event => event.type === type).map(event => event.delta).join("")
  return {
    types: events.map(event => event.type),
    last,
    output: (last.response?.output ?? []) as Json[],
    text: joined("response.output_text.delta"),
    thoughts: joined("response.reasoning_summary_text.delta"),
    /** The items as a client keeps them for the next turn. */
    items: events.filter(event => event.type === "response.output_item.done").map(event => event.item as Json),
  }
}

const claude = (...blocks: Json[]) =>
  stream(
    { type: "message_start", message: { id: "msg_a", type: "message", role: "assistant", content: [], model: "claude", usage: { input_tokens: 10, cache_read_input_tokens: 30, output_tokens: 0 } } },
    ...blocks,
    { type: "message_delta", delta: { stop_reason: blocks.some(({ content_block }) => content_block?.type === "tool_use") ? "tool_use" : "end_turn" }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  )
const block = (index: number, content_block: Json, ...deltas: Json[]) => [
  { type: "content_block_start", index, content_block },
  ...deltas.map(delta => ({ type: "content_block_delta", index, delta })),
  { type: "content_block_stop", index },
]
const gemini = (parts: Json[], finishReason = "STOP") =>
  stream({
    candidates: [{ content: { role: "model", parts }, finishReason }],
    usageMetadata: { promptTokenCount: 40, cachedContentTokenCount: 30, candidatesTokenCount: 5, thoughtsTokenCount: 4, totalTokenCount: 49 },
  })
const interactions = (status: string, ...steps: [step: Json, ...deltas: Json[]][]) =>
  stream(
    { event_type: "interaction.created", interaction: { id: "int_1" } },
    ...steps.flatMap(([step, ...deltas], index) => [
      { event_type: "step.start", index, step },
      ...deltas.map(delta => ({ event_type: "step.delta", index, delta })),
      { event_type: "step.stop", index },
    ]),
    {
      event_type: "interaction.completed",
      interaction: {
        id: "int_1",
        status,
        usage: { total_input_tokens: 40, total_cached_tokens: 30, total_output_tokens: 5, total_thought_tokens: 4, total_tokens: 49 },
      },
    },
  )
const chat = (...deltas: Json[]) =>
  stream(
    ...deltas.map(delta => ({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })),
    { id: "c", choices: [{ index: 0, delta: {}, finish_reason: deltas.some(delta => delta.tool_calls) ? "tool_calls" : "stop" }] },
    { id: "c", choices: [], usage: { prompt_tokens: 40, prompt_tokens_details: { cached_tokens: 30 }, completion_tokens: 9, total_tokens: 49 } },
    "[DONE]",
  )

const PICTURE = "data:image/png;base64,iVBORw0KGgo="
const PDF = "data:application/pdf;base64,JVBERi0="
const TOOLS = [{ type: "function", name: "read", description: "Reads", parameters: { type: "object", properties: { path: { type: "string" } } } }]
const QUESTION = [
  { role: "system", content: "Be kind." },
  {
    role: "user",
    content: [
      { type: "input_text", text: SECRETS.text },
      { type: "input_image", image_url: PICTURE },
      { type: "input_file", filename: "a.pdf", file_data: PDF },
    ],
  },
]
const FOUND = [{ type: "input_text", text: "a badger" }, { type: "input_image", image_url: PICTURE }]
const results = (items: Json[]) =>
  items.filter(({ type }) => type === "function_call").map(({ call_id }) => ({ type: "function_call_output", call_id, output: FOUND }))

/** How each protocol thinks, calls two tools at once and then answers, and what it must get back in between. */
const PROTOCOLS = {
  claude: {
    effort: "high",
    first: () =>
      claude(
        ...block(0, { type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "Hmm" }, { type: "signature_delta", signature: "signed-a" }),
        ...block(1, { type: "tool_use", id: "toolu_1", name: "read", input: {} }, { type: "input_json_delta", partial_json: '{"path":' }, { type: "input_json_delta", partial_json: '"a"}' }),
        ...block(2, { type: "tool_use", id: "toolu_2", name: "read", input: {} }, { type: "input_json_delta", partial_json: '{"path":"b"}' }),
      ),
    last: () => claude(...block(0, { type: "text", text: "" }, { type: "text_delta", text: "A " }, { type: "text_delta", text: "badger" })),
    url: "https://api.anthropic.com/v1/messages?beta=true",
    key: "x-api-key",
    asked: (json: Json) => {
      expect(json.thinking).toMatchObject({ type: "enabled", budget_tokens: 2000 })
      expect(json.system[0].text).toBe("Be kind.")
      expect(json.messages[0].content.map(({ type }: Json) => type)).toEqual(["text", "image", "document"])
      expect(json.tools[0]).toMatchObject({ name: "read", input_schema: TOOLS[0].parameters })
      expect(JSON.stringify(json)).toContain("cache_control")
    },
    answered: ({ messages }: Json) => {
      expect(messages[1].content).toMatchObject([
        { type: "thinking", thinking: "Hmm", signature: "signed-a" },
        { type: "tool_use", id: "toolu_1", input: { path: "a" } },
        { type: "tool_use", id: "toolu_2", input: { path: "b" } },
      ])
      expect(messages[2].content).toMatchObject([{ tool_use_id: "toolu_1" }, { tool_use_id: "toolu_2" }])
      expect(messages[2].content[0].content.map(({ type }: Json) => type)).toEqual(["text", "image"])
    },
  },
  gemini: {
    effort: "low",
    first: () =>
      gemini([
        { text: "Hmm", thought: true },
        { functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "signed-g" },
        { functionCall: { name: "read", args: { path: "b" } } },
      ]),
    last: () => gemini([{ text: "A badger", thoughtSignature: "signed-text" }]),
    url: "https://generativelanguage.googleapis.com/v1beta/models/gemini:streamGenerateContent?alt=sse",
    key: "x-goog-api-key",
    asked: (json: Json) => {
      expect(json.generationConfig.thinkingConfig).toEqual({ thinkingLevel: "low", includeThoughts: true })
      expect(json.systemInstruction.parts[0].text).toBe("Be kind.")
      expect(json.contents[0].parts.map((part: Json) => part.inlineData?.mimeType)).toEqual([undefined, "image/png", "application/pdf"])
    },
    answered: ({ contents }: Json) => {
      const calls = contents[1].parts.filter((part: Json) => part.functionCall)
      expect(calls).toMatchObject([
        { functionCall: { name: "read", args: { path: "a" } }, thoughtSignature: "signed-g" },
        { functionCall: { name: "read", args: { path: "b" } } },
      ])
      expect(calls[1].thoughtSignature).not.toBe("signed-g")
      expect(JSON.stringify(contents.slice(2))).toContain("a badger")
      expect(JSON.stringify(contents.slice(2))).toContain("iVBORw0KGgo=")
    },
  },
  "gemini-new": {
    effort: "low",
    first: () =>
      interactions(
        "requires_action",
        [{ type: "thought" }, { type: "thought_summary", content: { type: "text", text: "Hmm" } }, { type: "thought_signature", signature: "signed-i" }],
        [{ type: "function_call", id: "fc_1", name: "read" }, { type: "arguments_delta", arguments: '{"path":"a"}' }, { type: "thought_signature", signature: "signed-call" }],
        [{ type: "function_call", id: "fc_2", name: "read", arguments: { path: "b" } }],
      ),
    last: () => interactions("completed", [{ type: "model_output" }, { type: "text", text: "A " }, { type: "text", text: "badger" }]),
    url: "https://generativelanguage.googleapis.com/v1beta/interactions",
    key: "x-goog-api-key",
    asked: (json: Json) => {
      expect(json.store).toBe(false)
      expect(json.generation_config).toMatchObject({ thinking_level: "low", thinking_summaries: "auto", max_output_tokens: 5000 })
      expect(json.system_instruction).toBe("Be kind.")
      expect(json.input[0].content.map(({ type }: Json) => type)).toEqual(["text", "image", "document"])
    },
    answered: ({ input }: Json) => {
      expect(input.slice(1)).toMatchObject([
        { type: "thought", signature: "signed-i", summary: [{ text: "Hmm" }] },
        { type: "function_call", id: "fc_1", arguments: { path: "a" }, signature: "signed-call" },
        { type: "function_call", id: "fc_2", arguments: { path: "b" } },
        { type: "function_result", call_id: "fc_1", name: "read", result: [{ type: "text", text: "a badger" }, { type: "image" }] },
        { type: "function_result", call_id: "fc_2", name: "read" },
      ])
    },
  },
  shop: {
    effort: "medium",
    first: () =>
      chat(
        { role: "assistant", reasoning_content: "Hmm" },
        { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "read", arguments: '{"path":' } }] },
        { tool_calls: [{ index: 0, function: { arguments: '"a"}' } }] },
        { tool_calls: [{ index: 1, id: "call_2", type: "function", function: { name: "read", arguments: '{"path":"b"}' } }] },
      ),
    last: () => chat({ content: "A " }, { content: "badger" }),
    url: "https://shop.test/v1/chat/completions",
    key: "authorization",
    asked: (json: Json) => {
      expect(json.reasoning_effort).toBe("medium")
      expect(json.messages[0]).toEqual({ role: "system", content: "Be kind." })
      expect(json.messages[1].content[1]).toMatchObject({ type: "image_url", image_url: { url: PICTURE } })
    },
    answered: ({ messages }: Json) => {
      expect(messages[2]).toMatchObject({
        role: "assistant",
        reasoning_content: "Hmm",
        tool_calls: [{ id: "call_1" }, { id: "call_2" }],
      })
      expect(messages.slice(3, 5)).toMatchObject([{ role: "tool", tool_call_id: "call_1" }, { role: "tool", tool_call_id: "call_2" }])
      expect(JSON.stringify(messages.slice(3))).toContain(PICTURE)
    },
  },
}

describe.each(Object.entries(PROTOCOLS))("a connected provider: %s", (name, protocol) => {
  test("thinks, uses tools over two turns and answers", async () => {
    const { ask } = await connected()
    const body = { input: QUESTION, tools: TOOLS, reasoning: { effort: protocol.effort }, max_output_tokens: 5000 }
    upstream.reply = protocol.first
    const first = await read(await ask(name, body))
    expect(first.thoughts).toBe("Hmm")
    expect(first.last).toMatchObject({ type: "response.completed", response: { status: "completed" } })
    const calls = first.items.filter(({ type }) => type === "function_call")
    expect(calls.map(call => JSON.parse(call.arguments))).toEqual([{ path: "a" }, { path: "b" }])
    expect(first.output.map(({ type }) => type)).toEqual(first.items.map(({ type }) => type))
    for (const { encrypted_content } of first.items.filter(({ type }) => type === "reasoning"))
      expect(encrypted_content).toMatch(/^gw-[0-9a-f]{8}:/)
    const [call] = upstream.calls
    expect(call.url).toBe(protocol.url)
    expect(call.headers.get(protocol.key)).toContain(SECRETS.provider)
    protocol.asked(call.json)

    upstream.reply = protocol.last
    const last = await read(await ask(name, { ...body, input: [...QUESTION, ...first.items, ...results(first.items)] }))
    expect(last.text).toBe("A badger")
    expect(last.last.response.usage).toMatchObject({ input_tokens: 40, input_tokens_details: { cached_tokens: 30 }, output_tokens: 9 })
    protocol.answered(upstream.calls[1].json)
  })

  test("answers at once when nobody wants a stream", async () => {
    const { ask } = await connected()
    upstream.reply = protocol.last
    const answer = (await (await ask(name, { input: SECRETS.text, stream: false })).json()) as Json
    expect(answer).toMatchObject({ object: "response", status: "completed", output: [{ type: "message" }], usage: { output_tokens: 9 } })
    expect(answer.output[0].content[0].text).toBe("A badger")
  })

  test("never sees the thoughts of another source", async () => {
    const { ask } = await connected()
    const foreign = { type: "reasoning", summary: [{ type: "summary_text", text: "elsewhere" }], encrypted_content: "gw-00000000:xyz" }
    upstream.reply = protocol.last
    const input = [{ role: "user", content: "a" }, foreign, { role: "assistant", content: [{ type: "output_text", text: "b" }] }, { role: "user", content: "c" }]
    await read(await ask(name, { input }))
    expect(upstream.calls[0].text).not.toMatch(/elsewhere|xyz/)
  })
})

describe("when a connected provider fails", () => {
  const refusal = (status: number, body: Json, headers?: Record<string, string>) => async () => {
    const gateway = await connected()
    upstream.reply = () => failure(status, body, headers)
    return { gateway, response: await gateway.ask("claude", { input: "a" }) }
  }

  test.each([
    [401, { error: { type: "authentication_error", message: "invalid x-api-key" } }, 503, "account_not_ready", /przestał działać/],
    [403, { error: { type: "permission_error", message: "no" } }, 404, "model_not_found", /nie jest dostępny/],
    [404, { error: { type: "not_found_error", message: "model: claude" } }, 404, "model_not_found", /nie jest dostępny/],
    [402, { error: { type: "billing_error", message: "no credit" } }, 429, "insufficient_quota", /Skończyły się środki/],
    [400, { error: { type: "invalid_request_error", message: "Your credit balance is too low" } }, 429, "insufficient_quota", /Skończyły się środki/],
  ])("with %p it says so in Polish", async (status, body, shown, code, message) => {
    const { response } = await refusal(status, { type: "error", ...body })()
    await refused(response, shown, code, message)
  })

  test("trouble of its own keeps its words, and OpenCode tries again when it said", async () => {
    const { response } = await refusal(429, { type: "error", error: { type: "rate_limit_error", message: "Slow down" } }, { "retry-after": "7" })()
    expect([response.status, response.headers.get("retry-after")]).toEqual([429, "7"])
    expect(await response.json()).toMatchObject({ error: { message: "Slow down" } })
  })

  test("a used-up limit says when it renews", async () => {
    const day = { error: { code: 429, status: "RESOURCE_EXHAUSTED", message: "You exceeded your current quota", details: [{ "@type": "type.googleapis.com/google.rpc.QuotaFailure", violations: [{ quotaId: "GenerateRequestsPerDayPerProjectPerModel-FreeTier" }] }] } }
    const { response } = await refusal(429, day, { "retry-after": "3600" })()
    await refused(response, 429, "insufficient_quota", /^Wykorzystano limit na modele\. Odnowi się (dziś|jutro)/)
  })

  test("a conversation that is too long is said the way OpenCode understands", async () => {
    const { response } = await refusal(400, { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 250000 tokens > 200000 maximum" } })()
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ error: { code: "context_length_exceeded" } })
  })

  test("the next source stands in, also when the stream fails before the first word", async () => {
    const { ask } = await connected()
    for (const broken of [
      () => failure(529, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
      () => stream({ type: "message_start", message: { id: "m", usage: {} } }, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }),
    ]) {
      upstream.reply = call => (call.url.includes("anthropic") ? broken() : PROTOCOLS.shop.last())
      expect((await read(await ask("spare", { input: "a" }))).text).toBe("A badger")
    }
  })

  test("in the middle of an answer it ends with the same short sentence", async () => {
    const { ask } = await connected()
    upstream.reply = () =>
      stream(
        { type: "message_start", message: { id: "m", usage: {} } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A bad" } },
        { type: "error", error: { type: "billing_error", message: "no credit" } },
      )
    const answer = await read(await ask("claude", { input: "a" }))
    expect(answer.text).toBe("A bad")
    expect(answer.last).toMatchObject({ type: "response.failed", response: { error: { message: expect.stringMatching(/Skończyły się środki/) } } })
  })

  test("an answer cut by its limit says why", async () => {
    const { ask } = await connected()
    upstream.reply = () => gemini([{ text: "A bad" }], "MAX_TOKENS")
    const { last } = await read(await ask("gemini", { input: "a" }))
    expect(last).toMatchObject({ type: "response.incomplete", response: { incomplete_details: { reason: "max_output_tokens" } } })
  })

  test("the provider stops when the person leaves", async () => {
    const { send } = await connected()
    const left = new AbortController()
    upstream.reply = () =>
      new Response(
        new ReadableStream({
          start: controller => controller.enqueue(new TextEncoder().encode(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "m", usage: {} } })}\n\n`)),
        }),
        { headers: { "content-type": "text/event-stream" } },
      )
    const response = await send("family", "/v1/responses", { model: "claude", input: "a", stream: true }, { signal: left.signal })
    const reading = response.text().catch(() => "")
    left.abort()
    await reading
    await until(() => upstream.calls[0].signal.aborted)
  })
})

describe("pictures", () => {
  const drawn = () => Response.json({ candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }, finishReason: "STOP" }] })

  test("are drawn by a connected provider in the shape OpenCode asked for", async () => {
    const { send } = await connected()
    upstream.reply = drawn
    const response = await send("family", "/v1/images/generations", { model: "obrazki", prompt: "a badger", size: "1360x768" })
    expect(await response.json()).toMatchObject({ data: [{ b64_json: "iVBORw0KGgo=" }] })
    expect(upstream.calls[0].json.generationConfig.imageConfig).toEqual({ aspectRatio: "16:9" })
  })

  test("may start from another picture", async () => {
    const { send } = await connected()
    upstream.reply = drawn
    const form = new FormData()
    form.set("model", "obrazki")
    form.set("prompt", "a hat")
    form.append("image[]", new File([Buffer.from("iVBORw0KGgo=", "base64")], "a.png", { type: "image/png" }))
    expect((await send("family", "/v1/images/edits", form)).status).toBe(200)
    expect(upstream.calls[0].text).toContain("iVBORw0KGgo=")
  })
})

describe("accounts that come by themselves", () => {
  const ids = (overview: Json) => overview.accounts.map(({ id }: Json) => id)

  test("are there for the whole family, without home, covered accounts, or excepted ones", async () => {
    const gateway = await connected({ connectedProviders: { except: ["shop", "claude-agent"] }, models: [] })
    gateway.catalog.providers = [{ id: "anthropic", name: "Anthropic" }]
    gateway.catalog.available = [
      ...ALL,
      model("openai", "gpt", "openai"),
      { ...CLAUDE, providerID: "claude-agent", package: "aisdk:@opencode/claude-agent" },
      model("home", "szybki", "openai-compatible/responses"),
    ]
    await gateway.setup()
    const overview = await gateway.rpc.call("overview")
    expect(ids(overview)).toEqual(["chatgpt", "console", "anthropic", "google"])
    expect(overview.accounts[2]).toEqual({ id: "anthropic", name: "Anthropic", provider: "anthropic", kind: "provider", family: true, ready: true })
    expect(overview.offers.filter(({ account }: Json) => account === "google").map(({ model, type }: Json) => [model, type])).toEqual([["gemini", "chat"], ["gemini-new", "chat"], ["painter", "image"]])
  })

  test("an unimportable provider package falls back to the next source", async () => {
    const gateway = await connected({
      models: [{ id: "spare", name: "Spare", sources: ["broken/model", "shop/maker/clever"] }],
    })
    gateway.catalog.available = [
      ...ALL,
      { ...CLAUDE, providerID: "broken", id: "model", modelID: "model", package: "aisdk:@opencode/nonexistent" },
    ]
    upstream.reply = PROTOCOLS.shop.last
    expect((await read(await gateway.ask("spare", { input: "a" }))).text).toBe("A badger")
  })

  test("isolates session affinity per client for connected providers", async () => {
    const gateway = await connected({
      models: [{ id: "local", name: "Local", sources: ["local/model"] }],
    })
    gateway.catalog.available = [
      ...ALL,
      model("local", "model", "openai-compatible/responses", {
        settings: { baseURL: "https://local.test/v1", apiKey: "local-token" },
        compatibility: { supportsPromptCacheKey: true },
      }),
    ]
    upstream.reply = () =>
      stream(
        { type: "response.created", response: { id: "resp_1" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
        { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "ok" },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ok" }] } },
        { type: "response.completed", response: { id: "resp_1", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      )
    const response = await gateway.send(
      "family",
      "/v1/responses",
      { model: "local", input: "hi", stream: true },
      { headers: { "x-opencode-session-id": "ses_shared" } },
    )
    expect((await read(response)).text).toBe("ok")
    const other = await gateway.send(
      "admin",
      "/v1/responses",
      { model: "local", input: "hi", stream: true },
      { headers: { "x-opencode-session-id": "ses_shared" } },
    )
    expect((await read(other)).text).toBe("ok")
    expect(upstream.calls[0].json.prompt_cache_key).toBe("gw:family:ses_shared")
    expect(upstream.calls[1].json.prompt_cache_key).toBe("gw:admin:ses_shared")

    const bodyOnly = await gateway.send(
      "family",
      "/v1/responses",
      { model: "local", input: "hi", stream: true, prompt_cache_key: "body-thread" },
    )
    expect((await read(bodyOnly)).text).toBe("ok")
    expect(upstream.calls[2].json.prompt_cache_key).toBe("gw:family:body-thread")
    for (const [cacheKey, kind] of [["x".repeat(129), "primary"], ["ses_shared", "title"]]) {
      await read(await gateway.send("family", "/v1/responses",
        { model: "local", input: "hi", stream: true, prompt_cache_key: cacheKey },
        { headers: { "x-opencode-request-kind": kind } }))
      expect(upstream.calls.at(-1)?.json.prompt_cache_key).toBeUndefined()
    }
  })

  test("handles external integration credentials when model settings already carry a local token", async () => {
    const gateway = await connected({
      models: [{ id: "local", name: "Local", sources: ["ext/model"] }],
    })
    gateway.signIns["ext"] = { credential: { type: "external" } as unknown as Credential, connected: true }
    gateway.catalog.available = [
      ...ALL,
      model("ext", "model", "openai-compatible/responses", {
        settings: { baseURL: "https://local.test/v1", apiKey: "local-token" },
      }),
    ]
    upstream.reply = () =>
      stream(
        { type: "response.created", response: { id: "resp_ext" } },
        { type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [] } },
        { type: "response.output_text.delta", output_index: 0, item_id: "msg_1", delta: "ext-ok" },
        { type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "ext-ok" }] } },
        { type: "response.completed", response: { id: "resp_ext", status: "completed", output: [], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
      )
    expect((await read(await gateway.ask("local", { input: "hi" }))).text).toBe("ext-ok")
    expect(upstream.calls[0].headers.get("authorization")).toBe("Bearer local-token")
  })

  test("loads a file:// image provider package dynamically", async () => {
    const dir = mkdtempSync(join(tmpdir(), "gw-file-img-"))
    const modPath = join(dir, "image-provider.mjs")
    writeFileSync(
      modPath,
      `export { model } from ${JSON.stringify(import.meta.resolve("@opencode/ai/providers/google/images"))};\n`,
    )
    try {
      const gateway = await connected({
        models: [{ id: "obrazki", name: "Obrazki", type: "image", sources: ["local-img/painter"] }],
      })
      gateway.catalog.available = [
        ...ALL,
        {
          ...PAINTER,
          providerID: "local-img",
          id: "painter",
          modelID: "painter",
          package: pathToFileURL(modPath).href,
          settings: { baseURL: "https://local.test/v1beta", apiKey: "img-secret" },
          headers: { "x-local-token": "img-secret" },
        },
      ]
      upstream.reply = () =>
        Response.json({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } }] }, finishReason: "STOP" }],
        })
      const response = await gateway.send("family", "/v1/images/generations", { model: "obrazki", prompt: "a star", size: "1024x1024" })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ data: [{ b64_json: "iVBORw0KGgo=" }] })
      expect(upstream.calls[0].headers.get("x-local-token")).toBe("img-secret")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("don't come unless the config says so", async () => {
    const gateway = await started()
    gateway.catalog.available = ALL
    expect(ids(await gateway.rpc.call("overview"))).toEqual(["chatgpt", "console"])
  })

  test("a disconnected one keeps its place in the settings, also over a save", async () => {
    const gateway = await connected()
    gateway.catalog.available = [SHOP]
    const { version, settings, accounts } = await gateway.rpc.call("overview")
    expect(accounts.filter(({ ready }: Json) => !ready).map(({ id }: Json) => id)).toContain("anthropic")
    settings.models[2].name = "Sklep"
    const saved = await gateway.rpc.call("save", { version, settings })
    expect(saved.settings.models.map(({ sources }: Json) => sources)).toEqual(settings.models.map(({ sources }: Json) => sources))

    await refused(await gateway.ask("claude", { input: "a" }), 503, "account_not_ready", "Konto anthropic nie jest połączone. Daj znać administratorowi.")
    upstream.reply = PROTOCOLS.shop.last
    expect((await read(await gateway.ask("spare", { input: "a" }))).text).toBe("A badger")
    const home = (await (await gateway.send("family", "/v1/home")).json()) as Json
    expect(home.models.map(({ id }: Json) => id)).toEqual(["shop", "spare"])

    gateway.catalog.available = ALL
    upstream.reply = PROTOCOLS.claude.last
    expect((await read(await gateway.ask("claude", { input: "a" }))).text).toBe("A badger")
  })

  test("a model that its provider no longer has is gone, and the next one answers", async () => {
    const gateway = await connected()
    gateway.catalog.available = [{ ...CLAUDE, id: "newer" }, SHOP]
    const { offers } = await gateway.rpc.call("overview")
    expect(offers.map(({ source }: Json) => source)).not.toContain("anthropic/claude")
    upstream.reply = PROTOCOLS.shop.last
    expect((await read(await gateway.ask("spare", { input: "a" }))).text).toBe("A badger")
    await refused(await gateway.ask("claude", { input: "a" }), 404, "model_not_found", /nie jest dostępny|nie ma/)
  })

  test("the admin can check one of their models", async () => {
    const gateway = await connected()
    upstream.reply = PROTOCOLS.gemini.last
    expect(await gateway.rpc.call("check", { source: "google/gemini" })).toMatchObject({ ok: true })
  })
})
