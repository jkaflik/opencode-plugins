const plain = text => ({ type: "plain_text", text })

export function choices(field) {
  if (field.type === "boolean") return [{ value: true, label: "Yes" }, { value: false, label: "No" }]
  return field.options ?? []
}

function active(field, previous) {
  return (field.when ?? []).every(({ key, op, value }) => {
    if (!Object.hasOwn(previous, key)) return false
    const equal = Array.isArray(previous[key]) ? previous[key].includes(value) : previous[key] === value
    return op === "eq" ? equal : op === "neq" && !equal
  })
}

const numbered = options => options.length > 100 || options.some(o => o.label.length > 75)
const input = (id, label, element, optional, hint) => ({
  type: "input", block_id: id, label: plain(label.slice(0, 200)), optional, element,
  ...(hint ? { hint: plain(hint.slice(0, 2000)) } : {}),
})

function fieldBlocks(field, id) {
  const label = field.title || field.key
  const options = choices(field)
  const multi = field.type === "multiselect"
  const required = field.required === true && field.default === undefined
  const hint = field.description
  if (field.type === "external") {
    let url
    try { url = new URL(field.url) } catch { /* Hand back to OpenCode below. */ }
    if (!url || !["https:", "http:"].includes(url.protocol) || url.href.length > 3000) throw new Error("Open this external field in OpenCode.")
    return [
      { type: "section", text: plain(label.slice(0, 3000)), accessory: {
        type: "button", action_id: `open_link_${id}`, text: plain("Open link"), url: url.href,
      } },
      input(id, "After completing the external step", { type: "checkboxes", action_id: "answer",
        options: [{ text: plain("I have finished"), value: "done" }] }, false, hint),
    ]
  }
  if (numbered(options)) {
    const lines = options.map((o, i) => `${i + 1}. ${o.label}`).join("\n")
    const help = `Enter ${multi ? "comma-separated choice numbers" : "one choice number"}.${field.custom ? " For another answer, start with text:." : ""}`
    const sections = lines.match(/[\s\S]{1,2800}/gu).map(text => ({ type: "section", text: plain(text) }))
    return [...sections, input(id, label, { type: "plain_text_input", action_id: "answer" }, !required, help)]
  }
  if (!options.length) {
    const element = { type: "plain_text_input", action_id: "answer", multiline: field.type === "string" || multi }
    if (field.default !== undefined) element.initial_value = [].concat(field.default).join("\n").slice(0, 3000)
    if (field.maxLength && field.maxLength < 3000) element.max_length = field.maxLength
    if (field.placeholder) element.placeholder = plain(field.placeholder.slice(0, 150))
    return [input(id, label, element, !required, [hint, multi && "Enter one value per line."].filter(Boolean).join(" "))]
  }
  const items = options.map((o, i) => ({ text: plain(o.label), value: String(i),
    ...(o.description ? { description: plain(o.description.slice(0, 75)) } : {}) }))
  const compact = items.length <= 10
  const type = multi ? (compact ? "checkboxes" : "multi_static_select") : (compact ? "radio_buttons" : "static_select")
  const element = { type, action_id: "answer", options: items }
  const defaults = [].concat(field.default ?? [])
  const selected = items.filter((_, i) => defaults.includes(options[i].value))
  if (selected.length) Object.assign(element, multi ? { initial_options: selected } : { initial_option: selected[0] })
  const blocks = [input(id, label, element, !required || Boolean(field.custom), hint)]
  if (field.custom) blocks.push(input(`${id}_custom`, "Other answer", { type: "plain_text_input", action_id: "answer", multiline: multi },
    true, multi ? "Add one extra choice per line." : "Overrides the selection above."))
  return blocks
}

// Put independent fields together. A dependent field starts a new view once its inputs are known.
export function formPage(form, metadata, start = 0, prior = {}) {
  const previous = Object.assign(Object.create(null), prior)
  const keysOnPage = new Set(), blocks = [], fields = []
  let next = start
  for (; next < form.fields.length; next++) {
    const field = form.fields[next]
    if (field.when?.some(c => !form.fields.slice(0, next).some(f => f.key === c.key))) throw new Error("Open this form in OpenCode: invalid field dependency.")
    if (field.when?.some(c => keysOnPage.has(c.key))) break
    if (!active(field, previous)) continue
    if (field.hidden && (field.default !== undefined || !field.required)) {
      if (field.default !== undefined) previous[field.key] = field.default
      continue
    }
    const cells = fieldBlocks(field, String(next))
    if (cells.length > 95) throw new Error("This field exceeds Slack’s modal size. Answer it in OpenCode.")
    if (blocks.length + cells.length > 95) break
    fields.push({ field, id: String(next) })
    blocks.push(...cells)
    keysOnPage.add(field.key)
  }
  if (!blocks.length) blocks.push({ type: "section", text: plain("All required steps are complete.") })
  return { fields, next, previous, view: { type: "modal", callback_id: "slack_socket_answer", private_metadata: metadata,
    title: plain(form.title.slice(0, 24) || "OpenCode"), submit: plain(next === form.fields.length ? "Submit" : "Next"),
    close: plain("Close"), notify_on_close: true, blocks } }
}

function fieldAnswer(field, data, custom) {
  const options = choices(field)
  const multi = field.type === "multiselect"
  const selected = data.selected_options ?? (data.selected_option ? [data.selected_option] : [])
  if (field.type === "external") {
    if (selected[0]?.value !== "done") throw new Error("Confirm that you completed the external step.")
    return true
  }
  let value = data.value
  if (numbered(options) && value) {
    if (field.custom && value.startsWith("text:")) value = multi ? [value.slice(5)] : value.slice(5)
    else {
      const indices = value.split(",").map(n => n.trim())
      if ((!multi && indices.length !== 1) || indices.some(n => !/^[1-9]\d*$/.test(n) || !options[Number(n) - 1])) throw new Error("Enter a listed choice number.")
      const values = indices.map(n => options[Number(n) - 1].value)
      value = multi ? values : values[0]
    }
  } else if (options.length) {
    const picked = selected.map(o => {
      if (!/^(0|[1-9]\d*)$/.test(o.value) || !options[Number(o.value)]) throw new Error("Choose a listed option.")
      return options[Number(o.value)].value
    })
    if (field.custom && custom) picked.push(...(multi ? custom.split("\n").map(v => v.trim()).filter(Boolean) : [custom]))
    value = multi ? [...new Set(picked)] : picked.at(-1)
  } else if (multi && value) value = value.split("\n").map(v => v.trim()).filter(Boolean)

  if (value == null || value === "" || (multi && !value.length)) {
    if (field.default !== undefined) return field.default
    if (field.required || field.minItems > 0) throw new Error("An answer is required.")
    return undefined
  }
  if (field.type === "number" || field.type === "integer") {
    value = String(value).trim() ? Number(value) : NaN
    if (!Number.isFinite(value) || (field.type === "integer" && !Number.isInteger(value))) throw new Error(`Enter a valid ${field.type}.`)
    if (value < field.minimum || value > field.maximum) throw new Error("Value outside the allowed range.")
  }
  if (multi && (value.length < field.minItems || value.length > field.maxItems)) throw new Error("Choose the required number of options.")
  if (typeof value === "string" && (value.length < field.minLength || value.length > field.maxLength)) throw new Error("Answer length outside the allowed range.")
  return value
}

export function readPage(page, values) {
  const answer = Object.assign(Object.create(null), page.previous)
  const errors = {}
  for (const { id, field } of page.fields) {
    try {
      const value = fieldAnswer(field, values[id]?.answer ?? {}, values[`${id}_custom`]?.answer?.value)
      if (value !== undefined) answer[field.key] = value
    } catch (e) { errors[id] = e.message }
  }
  return { answer, errors }
}
