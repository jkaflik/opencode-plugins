import { mkdir, readFile, rename, writeFile } from "node:fs/promises"
import { dirname } from "node:path"
import { randomUUID } from "node:crypto"

export interface Grant {
  access_token: string
  refresh_token?: string
  expires_at?: number
  organization_id?: string
}

export async function writeGrant(file: string, grant: Grant): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  await writeFile(temporary, JSON.stringify(grant), { mode: 0o600, flag: "wx" })
  await rename(temporary, file)
}

export async function readGrant(file: string): Promise<Grant> {
  const grant = JSON.parse(await readFile(file, "utf8")) as Grant
  if (!grant.access_token) throw new Error("Missing access_token in Linear grant")
  return grant
}

// Keep the rotating grant outside both the checkout and OpenCode's project config.
export async function readToken(file: string, client: string): Promise<string> {
  const grant = await readGrant(file)
  if (!grant.expires_at || grant.expires_at > Date.now() + 120_000) return grant.access_token
  if (!grant.refresh_token) throw new Error("Linear grant needs renewal")
  const params = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: grant.refresh_token,
    client_id: client,
  })
  if (process.env.LINEAR_CLIENT_SECRET) params.set("client_secret", process.env.LINEAR_CLIENT_SECRET)
  const response = await fetch("https://api.linear.app/oauth/token", {
    method: "POST",
    body: params,
    signal: AbortSignal.timeout(6000),
  })
  if (!response.ok) throw new Error(`Linear token refresh: HTTP ${response.status}`)
  const next = await response.json() as Grant & { expires_in: number }
  if (!next.access_token || !next.refresh_token || !(next.expires_in > 0)) throw new Error("Invalid Linear token response")
  await writeGrant(file, {
    access_token: next.access_token,
    refresh_token: next.refresh_token,
    expires_at: Date.now() + next.expires_in * 1000,
    ...(grant.organization_id ? { organization_id: grant.organization_id } : {}),
  })
  return next.access_token
}
