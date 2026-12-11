import { request as httpRequest } from "node:http"
import { request as httpsRequest } from "node:https"
import { readFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"

const REGISTRY = Symbol.for("opencode-openbao.runtime.v1")
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/
const SAFE_PATH_RE = /^[A-Za-z0-9][A-Za-z0-9/_.-]*$/
const MAX_OUTPUT_BYTES = 64 * 1024
const DEFAULT_TIMEOUT_MS = 120_000
const MAX_TIMEOUT_MS = 600_000
const TOKEN_MARGIN_MS = 60_000

export interface OpenBaoConfig {
  addr: string
  tlsServerName?: string
  role: string
  tokenFile: string
  authMount: string
  mount: string
}

export interface SecretRef {
  path: string
  field: string
  mount?: string
}

export interface HttpResponse {
  status: number
  body: string
}

export type RequestFn = (input: {
  url: string
  method: "GET" | "POST"
  headers: Record<string, string>
  body?: string
  tlsServerName?: string
  signal?: AbortSignal
}) => Promise<HttpResponse>

export function defaultRequest(input: Parameters<RequestFn>[0]): Promise<HttpResponse> {
  const parsed = new URL(input.url)
  const isHttps = parsed.protocol === "https:"
  const fn = isHttps ? httpsRequest : httpRequest

  return new Promise((resolve, reject) => {
    const req = fn(
      {
        hostname: parsed.hostname,
        port: parsed.port || (isHttps ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method: input.method,
        headers: input.headers,
        ...(isHttps && input.tlsServerName ? { servername: input.tlsServerName } : {}),
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on("data", (chunk: Buffer | string) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)))
        res.on("end", () => {
          resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") })
        })
      },
    )

    const onAbort = () => req.destroy(new Error("OpenBao request aborted"))
    if (input.signal) {
      if (input.signal.aborted) {
        onAbort()
        return
      }
      input.signal.addEventListener("abort", onAbort, { once: true })
    }

    req.on("timeout", () => req.destroy(new Error("OpenBao request timed out")))
    req.on("error", (err) => {
      input.signal?.removeEventListener("abort", onAbort)
      reject(err)
    })
    req.on("close", () => {
      input.signal?.removeEventListener("abort", onAbort)
    })

    if (input.body) req.write(input.body)
    req.end()
  })
}

export function sanitizeSecretPath(raw: string): string {
  const trimmed = raw.trim().replace(/^\/+|\/+$/g, "")
  if (!trimmed || trimmed.includes("..") || !SAFE_PATH_RE.test(trimmed)) {
    throw new Error(`Invalid OpenBao secret path: ${raw}`)
  }
  return trimmed
}

export function redactSecrets(text: string, secrets: readonly string[]): string {
  if (!text) return text
  const needles = new Set<string>()
  for (const raw of secrets) {
    if (!raw) continue
    needles.add(raw)
    if (raw.length >= 4) {
      needles.add(encodeURIComponent(raw))
      needles.add(Buffer.from(raw, "utf8").toString("base64"))
    }
  }
  const sorted = [...needles].filter(Boolean).sort((a, b) => b.length - a.length)
  let out = text
  for (const needle of sorted) {
    out = out.replaceAll(needle, "[REDACTED]")
  }
  return out
}

export class OpenBaoClient {
  private token = ""
  private expiresAt = 0
  private loginInFlight: Promise<string> | undefined
  private readonly baseUrl: string
  private readonly request: RequestFn

  constructor(
    private readonly config: OpenBaoConfig,
    deps: { request?: RequestFn } = {},
  ) {
    this.baseUrl = config.addr.replace(/\/+$/, "")
    this.request = deps.request ?? defaultRequest
  }

  private async authenticate(force: boolean, signal?: AbortSignal): Promise<string> {
    if (!force && this.token && Date.now() < this.expiresAt) {
      return this.token
    }
    this.loginInFlight ??= (async () => {
      const jwt = (await readFile(this.config.tokenFile, "utf8")).trim()
      if (!jwt) throw new Error(`OpenBao Kubernetes token file is empty: ${this.config.tokenFile}`)
      const authMount = sanitizeSecretPath(this.config.authMount)
      const res = await this.request({
        url: `${this.baseUrl}/v1/auth/${authMount}/login`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: this.config.role, jwt }),
        tlsServerName: this.config.tlsServerName,
        signal,
      })
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`OpenBao Kubernetes login failed (HTTP ${res.status})`)
      }
      const parsed = JSON.parse(res.body) as {
        auth?: { client_token?: string; lease_duration?: number }
      }
      const clientToken = parsed.auth?.client_token
      if (!clientToken) throw new Error("OpenBao login response missing client_token")
      const leaseSec = typeof parsed.auth?.lease_duration === "number" && parsed.auth.lease_duration > 0
        ? parsed.auth.lease_duration
        : 3600
      this.token = clientToken
      this.expiresAt = Date.now() + Math.max(30_000, leaseSec * 1000 - TOKEN_MARGIN_MS)
      return clientToken
    })().finally(() => {
      this.loginInFlight = undefined
    })
    return this.loginInFlight
  }

  async readKv2(path: string, mount = this.config.mount, signal?: AbortSignal): Promise<{ data: Record<string, string>; version: number | null }> {
    const cleanMount = sanitizeSecretPath(mount)
    const cleanPath = sanitizeSecretPath(path)

    const attempt = async (forceAuth: boolean) => {
      const token = await this.authenticate(forceAuth, signal)
      return this.request({
        url: `${this.baseUrl}/v1/${cleanMount}/data/${cleanPath}`,
        method: "GET",
        headers: { "x-vault-token": token },
        tlsServerName: this.config.tlsServerName,
        signal,
      })
    }

    let res = await attempt(false)
    if (res.status === 403) {
      this.token = ""
      this.expiresAt = 0
      res = await attempt(true)
    }

    if (res.status === 404) {
      throw new Error(`OpenBao secret not found: ${cleanMount}/${cleanPath}`)
    }
    if (res.status === 403) {
      throw new Error(`OpenBao access denied: ${cleanMount}/${cleanPath}`)
    }
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`OpenBao read failed (HTTP ${res.status}) for ${cleanMount}/${cleanPath}`)
    }

    const parsed = JSON.parse(res.body) as {
      data?: { data?: Record<string, unknown>; metadata?: { version?: number } }
    }
    const rawData = parsed.data?.data ?? {}
    const data: Record<string, string> = {}
    for (const [key, value] of Object.entries(rawData)) {
      if (value !== null && value !== undefined) {
        data[key] = typeof value === "string" ? value : JSON.stringify(value)
      }
    }
    const version = typeof parsed.data?.metadata?.version === "number" ? parsed.data.metadata.version : null
    return { data, version }
  }

  async checkKv2(path: string, mount = this.config.mount, signal?: AbortSignal): Promise<{ mount: string; path: string; version: number | null; fields: string[] }> {
    const cleanMount = sanitizeSecretPath(mount)
    const cleanPath = sanitizeSecretPath(path)
    const { data, version } = await this.readKv2(cleanPath, cleanMount, signal)
    return { mount: cleanMount, path: cleanPath, version, fields: Object.keys(data).sort() }
  }
}

async function readBounded(stream: ReadableStream<Uint8Array> | null): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false }
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  let truncated = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value) continue
      if (total < MAX_OUTPUT_BYTES) {
        const remaining = MAX_OUTPUT_BYTES - total
        if (value.byteLength <= remaining) {
          chunks.push(value)
          total += value.byteLength
        } else {
          chunks.push(value.subarray(0, remaining))
          total += remaining
          truncated = true
        }
      } else {
        truncated = true
      }
    }
  } finally {
    reader.releaseLock()
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated }
}

export async function runWithSecrets(
  client: OpenBaoClient,
  input: {
    secrets: Record<string, SecretRef>
    command: string
    cwd: string
    timeoutMs?: number
  },
  signal?: AbortSignal,
): Promise<{ exitCode: number; stdout: string; stderr: string; truncated: boolean }> {
  const entries = Object.entries(input.secrets)
  if (!entries.length) {
    throw new Error("Provide at least one secret mapping in `secrets`.")
  }

  const injected: Record<string, string> = {}
  const secretValues: string[] = []
  const cache = new Map<string, Record<string, string>>()

  for (const [envName, ref] of entries) {
    if (!ENV_NAME_RE.test(envName)) {
      throw new Error(`Invalid environment variable name: ${envName}`)
    }
    const cleanPath = sanitizeSecretPath(ref.path)
    const cleanMount = ref.mount ? sanitizeSecretPath(ref.mount) : undefined
    const cacheKey = `${cleanMount ?? ""}:${cleanPath}`
    let data = cache.get(cacheKey)
    if (!data) {
      const loaded = await client.readKv2(cleanPath, cleanMount, signal)
      data = loaded.data
      cache.set(cacheKey, data)
    }
    const value = data[ref.field]
    if (value === undefined) {
      throw new Error(`Field "${ref.field}" not found in OpenBao secret "${cleanPath}"`)
    }
    injected[envName] = value
    secretValues.push(value)
  }

  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    Math.max(1000, typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) ? input.timeoutMs : DEFAULT_TIMEOUT_MS),
  )

  const proc = Bun.spawn(["/bin/sh", "-c", input.command], {
    cwd: input.cwd,
    env: { ...process.env, ...injected },
    stdout: "pipe",
    stderr: "pipe",
  })

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    proc.kill("SIGTERM")
  }, timeoutMs)

  const onAbort = () => proc.kill("SIGTERM")
  signal?.addEventListener("abort", onAbort, { once: true })

  try {
    const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
      readBounded(proc.stdout),
      readBounded(proc.stderr),
      proc.exited,
    ])
    const stdout = redactSecrets(stdoutRaw.text, secretValues)
    const stderrBase = redactSecrets(stderrRaw.text, secretValues)
    const stderr = timedOut ? `${stderrBase}\n[openbao_run] Command timed out after ${timeoutMs}ms.`.trim() : stderrBase
    return {
      exitCode,
      stdout,
      stderr,
      truncated: stdoutRaw.truncated || stderrRaw.truncated,
    }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener("abort", onAbort)
  }
}

function resolveConfig(options: Record<string, unknown> | undefined): OpenBaoConfig | undefined {
  const str = (opt: unknown, envKey: string, fallback = "") =>
    (typeof opt === "string" && opt.trim()) || (process.env[envKey] ?? "").trim() || fallback

  const addr = str(options?.addr, "OPENBAO_ADDR")
  const role = str(options?.role, "OPENBAO_ROLE")
  const tokenFile = str(options?.tokenFile, "OPENBAO_TOKEN_FILE")
  if (!addr || !role || !tokenFile) return undefined

  return {
    addr,
    tlsServerName: str(options?.tlsServerName, "OPENBAO_TLS_SERVER_NAME") || undefined,
    role,
    tokenFile,
    authMount: str(options?.authMount, "OPENBAO_AUTH_MOUNT", "kubernetes"),
    mount: str(options?.mount, "OPENBAO_MOUNT", "secret"),
  }
}

interface SharedRuntime {
  refs: number
  client: OpenBaoClient
}

export default Plugin.define({
  id: "openbao",
  async setup(ctx) {
    const config = resolveConfig(ctx.options as Record<string, unknown> | undefined)
    if (!config) return

    const g = globalThis as Record<symbol, SharedRuntime | undefined>
    const shared = (g[REGISTRY] ??= { refs: 0, client: new OpenBaoClient(config) })
    shared.refs++

    const reg = await ctx.tool.transform((editor) => {
      editor.add({
        name: "openbao_check",
        description:
          "Check whether an OpenBao KV v2 secret exists and list its field names and version without ever returning secret values.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            path: { type: "string", description: "Secret path under the KV v2 mount, e.g. agents/mlody/github" },
            mount: { type: "string", description: "Optional KV v2 mount name (defaults to secret)" },
          },
          required: ["path"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as { path: string; mount?: string }
          const cleanPath = sanitizeSecretPath(input.path)
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "openbao_check",
            resources: [cleanPath],
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
          const info = await shared.client.checkKv2(cleanPath, input.mount, context.signal)
          return { content: JSON.stringify(info, null, 2) }
        },
      })

      editor.add({
        name: "openbao_run",
        description:
          "Run a shell command with OpenBao KV v2 secret fields injected as environment variables. Secret values are never shown to the model and are redacted from stdout/stderr.",
        options: { codemode: false },
        input: {
          type: "object",
          properties: {
            secrets: {
              type: "object",
              description: "Map of environment variable names to OpenBao secret path and field references.",
              additionalProperties: {
                type: "object",
                properties: {
                  path: { type: "string", description: "Secret path, e.g. agents/mlody/github" },
                  field: { type: "string", description: "Field name within the secret, e.g. token" },
                  mount: { type: "string", description: "Optional KV v2 mount name (defaults to secret)" },
                },
                required: ["path", "field"],
                additionalProperties: false,
              },
            },
            command: { type: "string", description: "Shell command executed via /bin/sh -c with the secret env vars injected." },
            cwd: { type: "string", description: "Optional working directory (defaults to current project directory)." },
            timeoutMs: { type: "number", description: "Optional timeout in milliseconds (default 120000, max 600000)." },
          },
          required: ["secrets", "command"],
          additionalProperties: false,
        },
        execute: async (rawInput, context) => {
          const input = rawInput as {
            secrets: Record<string, SecretRef>
            command: string
            cwd?: string
            timeoutMs?: number
          }
          const resources = [...new Set(Object.values(input.secrets).map((ref) => sanitizeSecretPath(ref.path)))]
          await ctx.permission.assert({
            sessionID: context.sessionID,
            agent: context.agent,
            action: "openbao_run",
            resources: resources.length ? resources : ["*"],
            source: { type: "tool", messageID: context.messageID, id: context.id },
          })
          const result = await runWithSecrets(
            shared.client,
            {
              secrets: input.secrets,
              command: input.command,
              cwd: input.cwd || ctx.location.directory,
              timeoutMs: input.timeoutMs,
            },
            context.signal,
          )
          const parts = [`exit_code: ${result.exitCode}`]
          if (result.stdout) parts.push(`stdout:\n${result.stdout}`)
          if (result.stderr) parts.push(`stderr:\n${result.stderr}`)
          if (result.truncated) parts.push("[output truncated to 64 KiB]")
          return { content: parts.join("\n\n") }
        },
      })
    })

    return async () => {
      await reg.dispose()
      if (--shared.refs === 0) {
        delete g[REGISTRY]
      }
    }
  },
})
