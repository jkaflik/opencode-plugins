import { describe, expect, test } from "bun:test"
import { nearestEffort } from "../src/fit"
import { CODEX, config, CONSOLE, failure, harness, logs, refused, SECRETS, sse, started, upstream } from "./harness"

harness()

const ask = { model: "szybki", input: SECRETS.text, stream: true }
const fine = () => sse({ type: "response.completed", response: { usage: {} } })
const refusing = (response: () => Response) => {
  upstream.reply = call => (call.url.startsWith(CODEX) ? response() : fine())
}
const settings = (more: object = {}) => {
  const value = config()
  Object.assign(value.models[0], more)
  return value
}
const limit = () => failure(429, { error: { type: "usage_limit_reached", message: "Limit" } })

describe("the next source stands in", () => {
  test("when an account can't be used", async () => {
    const gateway = await started()
    const reasons: [() => Response, string][] = [
      [() => failure(401, { error: { code: "token_revoked" } }), "401"],
      [() => failure(403, { error: { code: "forbidden" } }), "403"],
      [() => failure(404, { error: { code: "model_not_found" } }), "404"],
      [() => failure(400, { detail: "The 'gpt-fast' model is not supported when using Codex with a ChatGPT account." }), "400"],
      [() => failure(429, { error: { message: "Too many requests" } }), "429"],
    ]
    for (const [response, note] of reasons) {
      refusing(response)
      expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(200)
      expect(logs.at(-1)).toContain(`source=console/gpt-fast`)
      expect(logs.at(-1)).toContain(`failed=chatgpt:${note}`)
    }
    gateway.openai.connected = false
    expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(200)
  })

  test("after a used-up limit only when the admin agreed", async () => {
    const careful = await started()
    refusing(limit)
    await refused(await careful.send("admin", "/v1/responses", ask), 429, "insufficient_quota", /limit konta ChatGPT/)
    expect(upstream.hosts()).toEqual(["chatgpt.com"])

    await careful.writeConfig(settings({ pastLimit: true }))
    expect((await careful.send("admin", "/v1/responses", ask)).status).toBe(200)
    expect(upstream.hosts().slice(1)).toEqual(["chatgpt.com", "console.test"])
  })

  test("when the refusal comes inside a stream that has said nothing yet", async () => {
    const gateway = await started(settings({ pastLimit: true }))
    const created = { type: "response.created", response: { id: "resp_1" } }
    for (const error of [{ code: "subscription_sharing_usage_limit_exceeded" }, { code: "server_error" }]) {
      upstream.calls = []
      refusing(() => sse(created, { type: "response.failed", response: { error } }))
      const text = await (await gateway.send("admin", "/v1/responses", ask)).text()
      expect(text).toBe(await fine().text())
      expect(upstream.hosts()).toEqual(["chatgpt.com", "console.test"])
    }

    // Too late: the person has already read a part of the answer.
    const delta = { type: "response.output_text.delta", delta: "Dzień" }
    upstream.calls = []
    refusing(() => sse(created, delta, { type: "response.failed", response: { error: { code: "server_error" } } }))
    expect(await (await gateway.send("admin", "/v1/responses", ask)).text()).toContain("Dzień")
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
  })

  test("a request that is wrong by itself goes nowhere else", async () => {
    const gateway = await started(settings({ pastLimit: true }))
    const event = { type: "response.failed", response: { error: { code: "context_length_exceeded", message: "Too long" } } }
    refusing(() => sse(event))
    expect(await (await gateway.send("admin", "/v1/responses", ask)).text()).toBe(await sse(event).text())
    expect(upstream.hosts()).toEqual(["chatgpt.com"])
  })

  test("and when nobody answers, the person reads why the first one didn't", async () => {
    const gateway = await started(settings({ pastLimit: true }))
    upstream.reply = call => (call.url.startsWith(CODEX) ? limit() : failure(500, { error: { message: "broken" } }))
    await refused(await gateway.send("admin", "/v1/responses", ask), 429, "insufficient_quota", /limit konta ChatGPT/)
    // "Tell the admin" helps less than what is wrong with the other one.
    gateway.openai.connected = false
    expect((await gateway.send("admin", "/v1/responses", ask)).status).toBe(500)
  })
})

describe("a request is made to fit its source", () => {
  const info = (providerID: string, id: string, input: string[], efforts: string[]) => ({
    providerID,
    id,
    limit: { context: 1000, output: 100 },
    capabilities: { tools: true, input, output: ["text"] },
    variants: efforts.map(id => ({ id })),
  })

  test("a picture goes to the first one that reads pictures, also one that a tool has read", async () => {
    const gateway = await started()
    gateway.catalog.available = [
      info("openai", "gpt-fast", ["text"], []),
      info("openai", "gpt-fast-2", ["text", "image"], []),
    ]
    await gateway.writeConfig(settings({ sources: ["chatgpt/gpt-fast", "console/gpt-fast-2"] }))
    const picture = [{ type: "input_image", image_url: "data:image/png;base64,aGk=" }]
    for (const input of [
      [{ type: "message", role: "user", content: picture }],
      [{ type: "function_call_output", call_id: "1", output: picture }],
    ])
      expect((await gateway.send("admin", "/v1/responses", { ...ask, input })).status).toBe(200)
    expect(upstream.hosts()).toEqual(["console.test", "console.test"])
    await gateway.send("admin", "/v1/responses", ask)
    expect(upstream.hosts().at(-1)).toBe("chatgpt.com")
  })

  test("the thinking time is the person's, or else the model's, in words the source knows", async () => {
    const gateway = await started(settings({ effort: "medium", sources: ["console/gpt-fast"] }))
    const sent = async (body: object) => {
      await gateway.send("family", "/v1/responses", { ...ask, ...body })
      return upstream.calls.at(-1)!.json.reasoning
    }
    // Nobody knows what this one supports, so its provider decides.
    expect(await sent({})).toEqual({ effort: "medium" })
    gateway.catalog.available = [info("openai", "gpt-fast", ["text"], ["none", "low", "high", "max"])]
    expect(await sent({})).toEqual({ effort: "low" })
    expect(await sent({ reasoning: { effort: "xhigh", summary: "auto" } })).toEqual({ effort: "high", summary: "auto" })
    gateway.catalog.available = [info("openai", "gpt-fast", ["text"], [])]
    expect(await sent({ reasoning: { effort: "high" } })).toBeUndefined()
  })

  test("the nearest effort is rather shorter, and never none by accident", () => {
    expect(nearestEffort("medium", ["low", "high"])).toBe("low")
    expect(nearestEffort("low", ["none", "high"])).toBe("high")
    expect(nearestEffort("none", ["low", "high"])).toBe("low")
    expect(nearestEffort("max", ["none", "thinking"])).toBeUndefined()
  })

  test("encrypted thoughts come back only to the one who wrote them", async () => {
    const gateway = await started(settings({ pastLimit: true }))
    const thought = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "c2VjcmV0" }
    const said = { type: "message", id: "chatcmpl-7", role: "assistant", content: [{ type: "output_text", text: 'zażółć "encrypted_content":"' }] }
    const events = [
      { type: "response.output_item.done", item: thought },
      { type: "response.output_item.done", item: said },
      { type: "response.completed", response: { output: [thought, said], usage: {} } },
    ]
    upstream.reply = () => sse(...events)
    const text = await (await gateway.send("admin", "/v1/responses", ask)).text()
    const received = text.trim().split("\n\n").map(line => JSON.parse(line.slice(6)))
    const [marked, answer] = received[2].response.output
    expect(marked.encrypted_content).toMatch(/^gw-[0-9a-f]{8}:c2VjcmV0$/)
    expect(received[0].item).toEqual(marked)
    expect(answer).toEqual(said)

    const plain = { type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "Hm" }] }
    const input = [plain, marked, answer]
    const { id, ...withoutID } = said
    await gateway.send("admin", "/v1/responses", { ...ask, input })
    expect(upstream.calls.at(-1)!.json.input).toEqual([thought, withoutID])

    refusing(limit)
    await gateway.send("admin", "/v1/responses", { ...ask, input })
    expect(upstream.calls.at(-1)!.url).toStartWith(CONSOLE)
    expect(upstream.calls.at(-1)!.json.input).toEqual([withoutID])
  })
})
