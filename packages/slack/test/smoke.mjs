// Exercise the installed OpenCode binary against an isolated profile, without Slack or a model provider.
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { setTimeout as delay } from "node:timers/promises"

const root = await mkdtemp(join(tmpdir(), "opencode-slack-smoke-"))
const plugin = fileURLToPath(new URL("../", import.meta.url))
for (const k of ["CONFIG", "STATE", "CACHE", "DATA"]) process.env[`XDG_${k}_HOME`] = join(root, k)
process.env.HOME = root
for (const k of Object.keys(process.env)) if (k.startsWith("OPENCODE_")) delete process.env[k]
const cfg = join(root, "CONFIG", "opencode")
await mkdir(cfg, { recursive: true })
await writeFile(join(cfg, "opencode.json"), JSON.stringify({ plugins: [plugin] }))
const server = spawn("opencode", ["serve", "--service"], { cwd: root, stdio: "ignore" })
const exit = once(server, "exit")
async function until(fn) {
  for (let i = 0; i < 80; i++) {
    const result = await fn()
    if (result) return result
    await delay(150)
  }
  throw new Error("OpenCode did not reach expected state")
}
try {
  const { Service } = await import("@opencode/client/service")
  const { OpenCode } = await import("@opencode/client")
  const { Slack } = await import("../src/rpc.js")
  const endpoint = await until(() => Service.discover())
  const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) })
  const rpc = client.rpc(Slack)
  const settings = await until(() => rpc.settings({}).catch(e => {
    if (e.type !== "rpc.unavailable") throw e
  }))
  assert.equal(settings.enabled, false)
  assert.equal(settings.allowAttachmentOnly, true)
  const saved = await rpc.save({ enabled: false, users: "U123", channels: "C123", agent: "", allowAttachmentOnly: false, revision: settings.revision })
  assert.equal(saved.users, "U123")
  assert.equal(saved.allowAttachmentOnly, false)
  const session = await client.session.create({ id: "ses_0123456789abcdef0123456789ab", metadata: { slackThread: "test" } })
  assert.equal(session.metadata.slackThread, "test")
  const { createBridge } = await import("../src/bridge.js")
  const bindings = new Map(), prompts = []
  const bridge = createBridge({ store: { thread: id => bindings.get(id), bind: row => bindings.set(row.id, row), receipt: () => false },
    config: { ...saved, enabled: true }, identity: { team: "T123", bot: "UBOT" },
    client: { ...client, session: { ...client.session, prompt: async input => prompts.push(input) } },
    signal: new AbortController().signal, call: async () => ({}) })
  await bridge.incoming({ team_id: "T123", event: { type: "app_mention", channel: "C123", user: "U123", ts: "1760000000.000001", text: "<@UBOT> test" } })
  assert.equal(prompts[0].text, "test")
  const instructions = await client.session.instructions.entry.list({ sessionID: prompts[0].sessionID })
  assert.ok(instructions.some(entry => entry.key === "slack-project" && entry.value.includes("slack_progress_note")))
  await client.session.command({ sessionID: session.id, name: "slack-settings", text: "" })
  const form = await until(async () => (await client.session.form.list({ sessionID: session.id }))[0])
  await client.session.form.reply({ sessionID: session.id, formID: form.id, answer: { enabled: false, users: "U234", allowAttachmentOnly: true } })
  assert.ok(!(await client.session.form.list({ sessionID: session.id })).some(f => f.id === form.id))
  await until(async () => {
    const current = await rpc.settings({})
    return current.users === "U234" && current.allowAttachmentOnly === true
  })
  console.log("OK: plugin RPC, native session binding, web command, form submission and settings persistence")
} finally {
  server.kill("SIGTERM")
  await exit
  await rm(root, { recursive: true, force: true })
}
