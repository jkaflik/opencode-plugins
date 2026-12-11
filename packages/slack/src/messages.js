import { mrkdwn } from "./mrkdwn.js"

// Only this declarative data format is accepted from a model. Slack actions are built by the plugin.
export const richInstructions = `For this Rich reply, use a card if it helps: return one JSON object with slackCard: 1, title, markdown (a complete standalone answer, including source links and important values), and optional fields, table and charts. fields: [{label,value}], table: {headers:[...],rows:[[...]]}. For a trend use {title,type:"line",categories:["Mon","Tue"],series:[{name:"Issues",values:[2,3]}]}; bar and area use the same shape. Pie uses {title,type:"pie",segments:[{label,value}]}. Include units in labels. Use only actual data, at most 10 fields, 20 table rows, 8 columns and 2 charts. No Slack actions or raw blocks. Normal Markdown is also fine.`

export function markdownPages(text, limit = 3800) {
  const pages = []
  let page = "", opener = "", marker = ""
  function flush() {
    if (page) pages.push(page + (marker ? `\n${marker}` : ""))
    page = opener ? `${opener}\n` : ""
  }
  for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    const fence = /^ {0,3}(`{3,}|~{3,})([^\n]*)\n?$/.exec(line)
    const opens = !marker && fence && line.length < limit / 3
    const closes = marker && fence && fence[1].startsWith(marker) && !fence[2].trim()
    const endMarker = opens ? fence[1] : closes ? "" : marker
    const reserved = endMarker ? endMarker.length + 1 : 0
    if (page && page !== `${opener}\n` && page.length + line.length + reserved > limit) flush()
    let rest = line
    while (page.length + rest.length + reserved > limit) {
      let n = limit - page.length - reserved
      if (!marker) {
        const space = rest.lastIndexOf(" ", n - 1)
        if (space > n / 2) n = space + 1
      }
      if (/[\uD800-\uDBFF]/.test(rest[n - 1])) n--
      if (n <= 0) n = 1
      page += rest.slice(0, n)
      rest = rest.slice(n)
      flush()
    }
    page += rest
    if (opens) { marker = fence[1]; opener = line.trimEnd() }
    if (closes) { marker = ""; opener = "" }
  }
  if (page.trim() && (!opener || page !== `${opener}\n`)) flush()
  return pages
}

function label(value, max) {
  return typeof value === "string" && value.trim() && value.length <= max
}
function list(value, max) { return Array.isArray(value) && value.length > 0 && value.length <= max }
const plain = text => ({ type: "plain_text", text })

function chartBlock(input) {
  if (!label(input?.title, 50)) return
  const { type, title, categories, series, segments } = input
  let chart
  if (type === "pie") {
    if (!list(segments, 12) || !segments.every(p => label(p?.label, 20) && Number.isFinite(p.value) && p.value > 0)) return
    chart = { type, segments: segments.map(({ label, value }) => ({ label, value })) }
  } else {
    if (!["line", "bar", "area"].includes(type) || !list(categories, 20) || !categories.every(c => label(c, 20)) ||
        new Set(categories).size !== categories.length || !list(series, 12) ||
        !series.every(s => label(s?.name, 20) && Array.isArray(s.values) && s.values.length === categories.length && s.values.every(Number.isFinite)) ||
        new Set(series.map(s => s.name)).size !== series.length) return
    chart = { type, axis_config: { categories }, series: series.map(s => ({
      name: s.name, data: categories.map((label, i) => ({ label, value: s.values[i] })),
    })) }
  }
  return { type: "data_visualization", title, chart }
}

function cardBlocks(card) {
  if (!label(card.title, 150) || card.markdown.length > 3700) return
  const blocks = [{ type: "header", text: plain(card.title) }, { type: "markdown", text: card.markdown }]
  if (card.fields !== undefined) {
    if (!list(card.fields, 10) || !card.fields.every(f => label(f?.label, 100) && label(f.value, 1800))) return
    blocks.push({ type: "section", fields: card.fields.map(f => plain(`${f.label}\n${f.value}`)) })
  }
  if (card.table !== undefined) {
    const { headers, rows } = card.table ?? {}
    if (!list(headers, 8) || !headers.every(c => label(c, 150)) || !list(rows, 20) ||
        !rows.every(r => Array.isArray(r) && r.length === headers.length && r.every(c => typeof c === "string" || Number.isFinite(c)))) return
    const cells = [headers, ...rows].map(r => r.map(c => ({ type: "raw_text", text: String(c) })))
    if (cells.flat().reduce((n, c) => n + c.text.length, 0) > 10000) return
    blocks.push({ type: "table", rows: cells })
  }
  if (card.charts !== undefined) {
    if (!list(card.charts, 2)) return
    for (const input of card.charts) {
      const block = chartBlock(input)
      if (!block) return
      blocks.push(block)
    }
  }
  return blocks
}

const rejectedLayout = error => ["invalid_blocks", "invalid_blocks_format", "unsupported_blocks", "markdown_conversion_failed"].includes(error?.code)

export async function publishReply(text, post) {
  const json = text.match(/^```(?:json)?\s*\n([\s\S]*)\n```$/i)?.[1] ?? text
  if (json.startsWith("{") && /"slackCard"\s*:\s*1\b/.test(json)) {
    let card
    try { card = JSON.parse(json) } catch { /* Keep malformed output readable below. */ }
    if (card?.slackCard === 1 && typeof card.markdown === "string" && card.markdown.trim()) {
      text = card.markdown
      const blocks = json.length < 64000 && cardBlocks(card)
      if (blocks) {
        try { await post(text, blocks); return }
        catch (error) { if (!rejectedLayout(error)) throw error }
      }
    }
  }
  for (const page of markdownPages(text)) {
    try { await post(page, [{ type: "markdown", text: page }]) }
    catch (error) {
      if (!rejectedLayout(error)) throw error
      // Only retry an explicitly rejected page, never a timeout or an earlier, delivered page.
      await post(mrkdwn(page) || page, undefined, true)
    }
  }
}
