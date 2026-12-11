import { readFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"

const REGISTRY = Symbol.for("opencode-loom-bot.runtime.v1")
const TOKEN_EXCHANGE_GRANT = "urn:ietf:params:oauth:grant-type:token-exchange"
const JWT_TOKEN_TYPE = "urn:ietf:params:oauth:token-type:jwt"
const REFRESH_MARGIN_S = 300
const MIN_REFRESH_DELAY_MS = 30_000
const INITIAL_RETRY_MS = 5_000
const MAX_RETRY_MS = 60_000

export interface LoomBotConfig {
  baseUrl: string
  clientId: string
  tokenFile: string
  toolset: string
  mcpName: string
}

export interface TokenResult {
  token: string
  expiresIn: number
}

export async function exchangeWorkloadToken(
  config: Pick<LoomBotConfig, "baseUrl" | "clientId" | "tokenFile">,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<TokenResult> {
  const subjectToken = (await readFile(config.tokenFile, "utf8")).trim()
  if (!subjectToken) {
    throw new Error(`Loom workload token file is empty: ${config.tokenFile}`)
  }

  const baseUrl = config.baseUrl.replace(/\/+$/, "")
  const body = new URLSearchParams({
    grant_type: TOKEN_EXCHANGE_GRANT,
    client_id: config.clientId,
    subject_token: subjectToken,
    subject_token_type: JWT_TOKEN_TYPE,
  })

  const fetchImpl = options.fetchImpl ?? fetch
  const signal = options.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)])
    : AbortSignal.timeout(15_000)

  const response = await fetchImpl(`${baseUrl}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
    signal,
  })

  if (!response.ok) {
    const detail = await response.text().catch(() => "")
    throw new Error(`Loom token exchange failed (${response.status}): ${detail.slice(0, 200)}`)
  }

  const payload = (await response.json()) as { access_token?: unknown; expires_in?: unknown }
  if (typeof payload.access_token !== "string" || !payload.access_token) {
    throw new Error("Loom token exchange response missing access_token")
  }

  const expiresIn =
    typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? payload.expires_in
      : 3600

  return { token: payload.access_token, expiresIn }
}

export function nextRefreshDelayMs(expiresInSeconds: number): number {
  const leadSeconds = expiresInSeconds > REFRESH_MARGIN_S + 30 ? expiresInSeconds - REFRESH_MARGIN_S : Math.floor(expiresInSeconds * 0.75)
  return Math.max(MIN_REFRESH_DELAY_MS, leadSeconds * 1000)
}

export interface LoomBotRuntime {
  refs: number
  readonly mcpUrl: string
  readonly mcpName: string
  token(): string
  addReloader(fn: () => Promise<void>): () => void
  ensureReady(): Promise<void>
  close(): void
}

export function createLoomBotRuntime(
  config: LoomBotConfig,
  deps: {
    fetchImpl?: typeof fetch
    setTimeoutImpl?: typeof setTimeout
    clearTimeoutImpl?: typeof clearTimeout
    onError?: (err: unknown) => void
  } = {},
): LoomBotRuntime {
  const setTimer = deps.setTimeoutImpl ?? setTimeout
  const clearTimer = deps.clearTimeoutImpl ?? clearTimeout
  const onError = deps.onError ?? ((err) => console.error("[loom-bot] Token refresh failed:", err instanceof Error ? err.message : err))

  const baseUrl = config.baseUrl.replace(/\/+$/, "")
  const mcpUrl = `${baseUrl}/mcp?toolset=${encodeURIComponent(config.toolset)}`
  const controller = new AbortController()
  const reloaders = new Set<() => Promise<void>>()

  let currentToken = ""
  let timer: ReturnType<typeof setTimeout> | undefined
  let retryDelay = INITIAL_RETRY_MS
  let initialPromise: Promise<void> | undefined

  function schedule(delayMs: number) {
    if (controller.signal.aborted) return
    if (timer !== undefined) clearTimer(timer)
    timer = setTimer(() => {
      void refresh()
    }, delayMs)
  }

  async function refresh() {
    if (controller.signal.aborted) return
    try {
      const result = await exchangeWorkloadToken(config, {
        fetchImpl: deps.fetchImpl,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      const changed = currentToken !== result.token
      currentToken = result.token
      retryDelay = INITIAL_RETRY_MS
      if (changed) {
        await Promise.allSettled([...reloaders].map((fn) => fn()))
      }
      schedule(nextRefreshDelayMs(result.expiresIn))
    } catch (error) {
      if (controller.signal.aborted) return
      onError(error)
      schedule(retryDelay)
      retryDelay = Math.min(MAX_RETRY_MS, retryDelay * 2)
    }
  }

  async function ensureReady() {
    if (currentToken) return
    initialPromise ??= (async () => {
      const result = await exchangeWorkloadToken(config, {
        fetchImpl: deps.fetchImpl,
        signal: controller.signal,
      })
      if (controller.signal.aborted) return
      currentToken = result.token
      retryDelay = INITIAL_RETRY_MS
      schedule(nextRefreshDelayMs(result.expiresIn))
    })().catch((err) => {
      initialPromise = undefined
      throw err
    })
    await initialPromise
  }

  return {
    refs: 0,
    mcpUrl,
    mcpName: config.mcpName,
    token: () => currentToken,
    addReloader(fn) {
      reloaders.add(fn)
      return () => reloaders.delete(fn)
    },
    ensureReady,
    close() {
      controller.abort()
      if (timer !== undefined) {
        clearTimer(timer)
        timer = undefined
      }
      reloaders.clear()
    },
  }
}

function resolveConfig(options: Record<string, unknown> | undefined): LoomBotConfig | undefined {
  const str = (opt: unknown, envKey: string, fallback = "") =>
    (typeof opt === "string" && opt.trim()) || (process.env[envKey] ?? "").trim() || fallback

  const baseUrl = str(options?.baseUrl, "LOOM_BASE_URL")
  const clientId = str(options?.clientId, "LOOM_CLIENT_ID")
  const tokenFile = str(options?.tokenFile, "LOOM_WORKLOAD_TOKEN_FILE")
  if (!baseUrl || !clientId || !tokenFile) return undefined

  return {
    baseUrl,
    clientId,
    tokenFile,
    toolset: str(options?.toolset, "LOOM_MCP_TOOLSET", "coding"),
    mcpName: str(options?.mcpName, "LOOM_MCP_NAME", "loom"),
  }
}

export default Plugin.define({
  id: "loom-bot",
  async setup(ctx) {
    const config = resolveConfig(ctx.options as Record<string, unknown> | undefined)
    if (!config) return

    const g = globalThis as Record<symbol, LoomBotRuntime | undefined>
    const shared = (g[REGISTRY] ??= createLoomBotRuntime(config))
    shared.refs++

    const removeReloader = shared.addReloader(() => ctx.mcp.reload())
    function release() {
      removeReloader()
      if (--shared.refs === 0) {
        delete g[REGISTRY]
        shared.close()
      }
    }

    try {
      await shared.ensureReady()
      await ctx.mcp.transform((editor) => {
        editor.set(shared.mcpName, {
          type: "remote",
          url: shared.mcpUrl,
          oauth: false,
          pool: true,
          headers: { Authorization: `Bearer ${shared.token()}` },
        })
      })
    } catch (error) {
      release()
      throw error
    }

    return release
  },
})
