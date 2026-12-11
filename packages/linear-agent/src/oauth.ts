import { createHash, randomBytes } from "node:crypto"
import type { Grant } from "./token"

export const OAUTH_CALLBACK_PATH = "/hooks/linear/oauth/callback"
export const DEFAULT_OAUTH_SCOPES = "read,write,app:assignable,app:mentionable"

const STATE_TTL_MS = 10 * 60_000
const MAX_PENDING_STATES = 16

interface PendingState {
  verifier: string
  redirectUri: string
  sessionID?: string
  expiresAt: number
}

export interface OAuthResult {
  grant: Grant
  organizationId: string
  organizationName?: string
  viewerName?: string
  sessionID?: string
}

export interface OAuthFlowConfig {
  clientId: string
  clientSecret?: string
  redirectUri: string
  scopes?: string
  expectedOrganizationId?: string
  onAuthorized: (result: OAuthResult) => Promise<void>
  onFailed?: (sessionID: string | undefined, message: string) => Promise<void>
}

export function resolveRedirectUri(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const explicit = env.LINEAR_REDIRECT_URI?.trim()
  if (explicit) return explicit
  const publicUrl = env.LINEAR_PUBLIC_URL?.trim()
  if (!publicUrl) return undefined
  return `${publicUrl.replace(/\/+$/, "")}${OAUTH_CALLBACK_PATH}`
}

function challenge(verifier: string) {
  return createHash("sha256").update(verifier).digest("base64url")
}

function escapeHtml(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
}

function htmlPage(status: number, title: string, heading: string, detail: string) {
  const body = `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head>
<body style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:64px auto;padding:0 20px;line-height:1.5;color:#111">
<h1>${escapeHtml(heading)}</h1>
<p>${escapeHtml(detail)}</p>
</body>
</html>`
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
      "x-content-type-options": "nosniff",
    },
  })
}

export function createOAuthFlow(config: OAuthFlowConfig) {
  const pending = new Map<string, PendingState>()

  function prune(now = Date.now()) {
    for (const [key, entry] of pending) {
      if (entry.expiresAt <= now) pending.delete(key)
    }
    while (pending.size >= MAX_PENDING_STATES) {
      const oldest = pending.keys().next().value
      if (oldest === undefined) break
      pending.delete(oldest)
    }
  }

  function start(sessionID?: string, options?: { updateScopes?: boolean }) {
    const now = Date.now()
    prune(now)
    const state = randomBytes(32).toString("base64url")
    const verifier = randomBytes(32).toString("base64url")
    const expiresAt = now + STATE_TTL_MS
    pending.set(state, { verifier, redirectUri: config.redirectUri, sessionID, expiresAt })

    const url = new URL("https://linear.app/oauth/authorize")
    url.searchParams.set("client_id", config.clientId)
    url.searchParams.set("redirect_uri", config.redirectUri)
    url.searchParams.set("response_type", "code")
    url.searchParams.set("scope", config.scopes || DEFAULT_OAUTH_SCOPES)
    url.searchParams.set("actor", "app")
    url.searchParams.set("state", state)
    url.searchParams.set("code_challenge", challenge(verifier))
    url.searchParams.set("code_challenge_method", "S256")
    url.searchParams.set("prompt", "consent")
    if (options?.updateScopes) url.searchParams.set("update_scopes_on_existing_token", "true")

    return { url: url.toString(), redirectUri: config.redirectUri, state, expiresAt }
  }

  async function handleCallback(request: Request): Promise<Response | undefined> {
    const parsed = new URL(request.url)
    if (parsed.pathname !== OAUTH_CALLBACK_PATH) return undefined
    if (request.method !== "GET") {
      return new Response(null, { status: 405, headers: { Allow: "GET" } })
    }

    const state = parsed.searchParams.get("state") ?? ""
    const error = parsed.searchParams.get("error")
    const errorDescription = parsed.searchParams.get("error_description")

    const entry = state ? pending.get(state) : undefined
    if (state) pending.delete(state)

    if (error) {
      const detail = errorDescription ? `${error}: ${errorDescription}` : error
      if (entry) await config.onFailed?.(entry.sessionID, `Linear authorization failed (${detail}).`)
      return htmlPage(400, "Linear authorization failed", "Linear authorization failed", detail)
    }

    if (!entry || entry.expiresAt <= Date.now()) {
      return htmlPage(
        400,
        "Invalid OAuth state",
        "Authorization link expired or invalid",
        "Run /linear-connect in OpenCode to generate a fresh authorization link.",
      )
    }

    const code = parsed.searchParams.get("code")
    if (!code) {
      await config.onFailed?.(entry.sessionID, "Linear callback did not include an authorization code.")
      return htmlPage(400, "Missing authorization code", "Missing authorization code", "Linear did not return a code parameter.")
    }

    try {
      const params = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: entry.redirectUri,
        client_id: config.clientId,
        code_verifier: entry.verifier,
      })
      if (config.clientSecret) params.set("client_secret", config.clientSecret)

      const tokenRes = await fetch("https://api.linear.app/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: params,
        signal: AbortSignal.timeout(10_000),
      })
      if (!tokenRes.ok) {
        throw new Error(`Token exchange failed (HTTP ${tokenRes.status})`)
      }
      const tokenPayload = await tokenRes.json() as {
        access_token?: string
        refresh_token?: string
        expires_in?: number
      }
      if (!tokenPayload.access_token) {
        throw new Error("Linear token response is missing access_token")
      }

      const infoRes = await fetch("https://api.linear.app/graphql", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${tokenPayload.access_token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ query: "query { organization { id name } viewer { id name } }" }),
        signal: AbortSignal.timeout(10_000),
      })
      if (!infoRes.ok) {
        throw new Error(`Failed to verify Linear workspace identity (HTTP ${infoRes.status})`)
      }
      const infoPayload = await infoRes.json() as {
        data?: {
          organization?: { id?: string; name?: string }
          viewer?: { id?: string; name?: string }
        }
      }
      const organizationId = infoPayload.data?.organization?.id
      if (!organizationId) {
        throw new Error("Linear API did not return an organization ID")
      }
      if (config.expectedOrganizationId && organizationId !== config.expectedOrganizationId) {
        const msg = "Authorized Linear workspace does not match LINEAR_ORGANIZATION_ID."
        await config.onFailed?.(entry.sessionID, msg)
        return htmlPage(403, "Workspace mismatch", "Wrong Linear workspace", msg)
      }

      const grant: Grant = {
        access_token: tokenPayload.access_token,
        ...(tokenPayload.refresh_token ? { refresh_token: tokenPayload.refresh_token } : {}),
        ...(typeof tokenPayload.expires_in === "number" && tokenPayload.expires_in > 0
          ? { expires_at: Date.now() + tokenPayload.expires_in * 1000 }
          : {}),
        organization_id: organizationId,
      }

      await config.onAuthorized({
        grant,
        organizationId,
        organizationName: infoPayload.data?.organization?.name,
        viewerName: infoPayload.data?.viewer?.name,
        sessionID: entry.sessionID,
      })

      const label = infoPayload.data?.organization?.name
        ? `${infoPayload.data.organization.name} (${organizationId})`
        : organizationId
      return htmlPage(
        200,
        "Linear connected",
        "Linear connected",
        `Connected workspace ${label}. You can close this tab and return to OpenCode.`,
      )
    } catch (err) {
      const message = err instanceof Error ? err.message : "OAuth exchange failed"
      await config.onFailed?.(entry.sessionID, `Linear authorization failed: ${message}`)
      return htmlPage(502, "Linear authorization error", "Could not complete Linear authorization", message)
    }
  }

  return { start, handleCallback }
}
