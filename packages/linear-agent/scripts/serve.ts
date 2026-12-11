import { randomBytes } from "node:crypto"

const directory = process.env.LINEAR_AGENT_DIRECTORY
if (!directory) throw new Error("Set LINEAR_AGENT_DIRECTORY to the configured checkout")
const password = process.env.OPENCODE_SERVER_PASSWORD || randomBytes(32).toString("base64url")
const port = Number(process.env.LINEAR_OPENCODE_PORT ?? 4096)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid LINEAR_OPENCODE_PORT")
const server = Bun.spawn(["opencode", "serve", "--hostname", "127.0.0.1", "--port", String(port)], {
  cwd: directory, env: { ...process.env, OPENCODE_SERVER_PASSWORD: password },
  stdout: "inherit", stderr: "inherit",
})
for (const signal of ["SIGTERM", "SIGINT"] as const) process.on(signal, () => server.kill(signal))

const headers = { Authorization: "Basic " + Buffer.from(`opencode:${password}`).toString("base64") }
const deadline = Date.now() + 60_000
try {
  let ready = false
  while (Date.now() < deadline && server.exitCode === null) {
    const response = await fetch(`http://127.0.0.1:${port}/api/plugin`, { headers, signal: AbortSignal.timeout(3000) }).catch(() => undefined)
    if (response?.ok) {
      const { data } = await response.json() as { data: { id?: string; state: { status: string; error?: string } }[] }
      const plugin = data.find(plugin => plugin.id === "linear-agent")
      if (plugin?.state.status === "failed") throw new Error(plugin.state.error)
      if (plugin?.state.status === "active") {
        ready = true
        break
      }
    }
    await Bun.sleep(200)
  }
  if (!ready) throw new Error("Linear plugin did not activate; check checkout configuration and server logs")
  console.log(`Linear webhook ready on 127.0.0.1:${process.env.LINEAR_WEBHOOK_PORT ?? 7941}/hooks/linear`)
  process.exitCode = await server.exited
} finally {
  if (server.exitCode === null) server.kill()
  await server.exited
}
