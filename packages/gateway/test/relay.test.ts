import { describe, expect, test } from "bun:test"
import { readUsage, relay, type Ending } from "../src/relay"

const encoder = new TextEncoder()
type Json = Record<string, unknown>

async function pass(pieces: Uint8Array[], rewrite?: (event: Json) => Json | undefined) {
  const endings: Ending[] = []
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(piece)
      controller.close()
    },
  })
  const chunks: Uint8Array[] = []
  let tail = ""
  for await (const chunk of relay(body, {
    mark: "mine:",
    rewrite,
    end: (ending, text) => {
      endings.push(ending)
      tail = text
    },
  }))
    chunks.push(chunk)
  return { bytes: Buffer.concat(chunks), chunks: chunks.map(chunk => Buffer.from(chunk).toString()), endings, tail }
}

/** Cuts `bytes` at every place in turn, and into single bytes. */
function* cuts(bytes: Uint8Array) {
  for (let at = 0; at <= bytes.length; at++) yield [bytes.subarray(0, at), bytes.subarray(at)]
  yield Array.from(bytes, (_, at) => bytes.subarray(at, at + 1))
}

describe("an event stream, however the network cuts it", () => {
  const events = [
    'event: response.created\ndata: {"type":"response.created"}\n\n',
    'data: {"type":"response.output_text.delta","delta":"zażółć 🐸 \\"error\\": {"}\r\n\r\n',
    ": ping\n\n",
    'data: {"type":"error","error":{"type":"limit"}}\n\n',
    "data: [DONE]\n\n",
  ]

  test("stays the same without an error to rewrite", async () => {
    const bytes = encoder.encode(events.join(""))
    for (const pieces of cuts(bytes)) {
      const result = await pass(pieces, () => undefined)
      expect(result.bytes.equals(bytes)).toBe(true)
      expect(result.endings).toEqual(["done"])
    }
  })

  test("changes only in the event that is rewritten", async () => {
    const expected = [...events.slice(0, 3), 'data: {"type":"error","text":"zażółć"}\n\n', events[4]].join("")
    for (const pieces of cuts(encoder.encode(events.join("")))) {
      const seen: Json[] = []
      const { bytes } = await pass(pieces, event => {
        seen.push(event)
        return { type: "error", text: "zażółć" }
      })
      expect(bytes.toString()).toBe(expected)
      expect(seen).toEqual([{ type: "error", error: { type: "limit" } }])
    }
  })

  test("only ever goes on in whole events", async () => {
    for (const pieces of cuts(encoder.encode(events.join("")))) {
      const { chunks } = await pass(pieces, () => undefined)
      for (const chunk of chunks) expect(chunk).toMatch(/\n\r?\n$/)
    }
  })

  test("an error without a closing blank line is rewritten too", async () => {
    const { bytes } = await pass([encoder.encode('event: error\ndata: {"type":"error"}')], () => ({ type: "error", n: 1 }))
    expect(bytes.toString()).toBe('event: error\ndata: {"type":"error","n":1}\n\n')
  })

  test("a large event passes in linear time", async () => {
    const piece = encoder.encode("x".repeat(16 * 1024))
    const pieces = [encoder.encode("data: "), ...Array.from({ length: 2000 }, () => piece), encoder.encode("\n\n")]
    const started = performance.now()
    const { bytes } = await pass(pieces, () => undefined)
    expect(bytes).toHaveLength(2000 * 16 * 1024 + 8)
    expect(performance.now() - started).toBeLessThan(2000)
  })
})

test("anything but an event stream passes piece by piece", async () => {
  const { chunks } = await pass([encoder.encode('{"a"'), encoder.encode(":1}")])
  expect(chunks).toEqual(['{"a"', ":1}"])
})

describe("token counts", () => {
  test("come from the end of either API's answer", () => {
    expect(readUsage('{"usage":{"input_tokens":9,"output_tokens":8},"text":""}')).toEqual({
      input: 9,
      cached: undefined,
      output: 8,
      cost: undefined,
    })
    expect(
      readUsage('data: {"usage": {"prompt_tokens": 5, "completion_tokens": 6, "prompt_tokens_details": {"cached_tokens": 4}}}'),
    ).toEqual({ input: 5, cached: 4, output: 6, cost: undefined })
  })

  test("are left out when there are none, or when a model only wrote about them", () => {
    expect(readUsage("data: [DONE]")).toEqual({})
    expect(readUsage(JSON.stringify({ text: '{"usage":{"input_tokens":9}}', usage: null }))).toEqual({})
  })
})
