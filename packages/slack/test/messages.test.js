import { expect, test } from "bun:test"
import { publishReply, markdownPages } from "../src/messages.js"

test("long code replies preserve content, fences and Unicode on each Slack page", () => {
  const code = "🔧".repeat(9000)
  const pages = markdownPages(`\`\`\`js\n${code}\n\`\`\``)
  expect(pages.length).toBeGreaterThan(1)
  for (const page of pages) {
    expect(page.length).toBeLessThanOrEqual(3800)
    expect(page.isWellFormed()).toBe(true)
    expect(page).toMatch(/^```js\n.+\n```$/s)
  }
  expect(pages.map(page => page.slice(6, -4)).join("")).toBe(code)
})

test("a rich reply renders a native table and chart alongside accessible standalone text", async () => {
  const text = "Checkout latency fell from 12 to 4 seconds."
  const input = { slackCard: 1, title: "Checkout latency", markdown: text, table: { headers: ["Week", "Seconds"], rows: [["A", 12], ["B", 4]] },
    charts: [{ title: "Checkout time (s)", type: "line", categories: ["A", "B"], series: [{ name: "Seconds", values: [12, 4] }] }] }
  const calls = []
  await publishReply(JSON.stringify(input), (...args) => calls.push(args))
  const [fallback, blocks] = calls[0]
  expect(fallback).toBe(text)
  expect(blocks.map(b => b.type)).toEqual(["header", "markdown", "table", "data_visualization"])
  expect(blocks.at(-1).chart.series[0].data[1]).toEqual({ label: "B", value: 4 })
})

test("a rejected layout falls back to mrkdwn without re-posting earlier pages or activating mentions", async () => {
  const delivered = []
  const para = "a".repeat(3600)
  await publishReply(`${para}\n\n${"b".repeat(300)} **fix** [docs](https://example.com) <!channel>`, (text, blocks, formatted) => {
    if (blocks && text.includes("fix")) throw Object.assign(new Error(), { code: "invalid_blocks" })
    delivered.push({ text, formatted })
  })
  expect(delivered).toHaveLength(2)
  expect(delivered[0].text.trim()).toBe(para)
  expect(delivered[1].formatted).toBe(true)
  expect(delivered[1].text).toContain("*fix* <https://example.com/|docs> &lt;!channel&gt;")
  let attempts = 0
  await expect(publishReply("hello", async () => { attempts++; throw new Error("timeout") })).rejects.toThrow("timeout")
  expect(attempts).toBe(1)
})

test("markdownPages does not emit an empty trailing code block when a fenced line ends on a page boundary", () => {
  const line = "x".repeat(30)
  const pages = markdownPages(`\`\`\`txt\n${line}\n\`\`\``, 42)
  expect(pages.length).toBeGreaterThanOrEqual(1)
  for (const page of pages) {
    expect(page).not.toBe("```txt\n\n```")
    expect(page.replace(/^```txt\n|\n```$/g, "").length).toBeGreaterThan(0)
  }
})
