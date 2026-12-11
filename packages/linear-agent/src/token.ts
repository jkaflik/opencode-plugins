import { readFile, rename, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"

interface Grant {
  access_token: string
  refresh_token?: string
  expires_at?: number
}

// Keep the rotating grant outside both the checkout and OpenCode's project config.
export async function readToken(file: string, client: string): Promise<string> {
  const grant: Grant = JSON.parse(await readFile(file, "utf8"))
  if (!grant.access_token) throw new Error("Missing access_token in Linear grant")
  if (!grant.expires_at || grant.expires_at > Date.now() + 120_000) return grant.access_token
  if (!grant.refresh_token || !process.env.LINEAR_CLIENT_SECRET) throw new Error("Linear grant needs renewal")
  const response = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: grant.refresh_token,
      client_id: client, client_secret: process.env.LINEAR_CLIENT_SECRET,
    }),
    signal: AbortSignal.timeout(6000),
  })
  if (!response.ok) throw new Error(`Linear token refresh: HTTP ${response.status}`)
  const next = await response.json() as Grant & { expires_in: number }
  if (!next.access_token || !next.refresh_token || !(next.expires_in > 0)) throw new Error("Invalid Linear token response")
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify({
    access_token: next.access_token, refresh_token: next.refresh_token, expires_at: Date.now() + next.expires_in * 1000,
  }), { mode: 0o600, flag: "wx" })
  await rename(temporary, file)
  return next.access_token
}
