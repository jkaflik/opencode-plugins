import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createLoomBotRuntime, exchangeWorkloadToken, nextRefreshDelayMs } from "./index.ts"

describe("loom-bot", () => {
  test("exchanges K8s projected OIDC token via RFC 8693 token-exchange", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-bot-test-"))
    const tokenFile = join(dir, "token")
    writeFileSync(tokenFile, "k8s.oidc.jwt\n", "utf8")

    let capturedUrl = ""
    let capturedBody = ""
    let capturedContentType = ""

    try {
      const result = await exchangeWorkloadToken(
        { baseUrl: "http://loom.local:7777/", clientId: "mlody", tokenFile },
        {
          fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
            capturedUrl = String(url)
            capturedContentType = new Headers(init?.headers).get("content-type") ?? ""
            capturedBody = String(init?.body ?? "")
            return new Response(JSON.stringify({ access_token: "loom.jwt.1", expires_in: 3600 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            })
          }) as typeof fetch,
        },
      )

      expect(result).toEqual({ token: "loom.jwt.1", expiresIn: 3600 })
      expect(capturedUrl).toBe("http://loom.local:7777/oauth/token")
      expect(capturedContentType).toBe("application/x-www-form-urlencoded")
      const params = new URLSearchParams(capturedBody)
      expect(params.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:token-exchange")
      expect(params.get("client_id")).toBe("mlody")
      expect(params.get("subject_token")).toBe("k8s.oidc.jwt")
      expect(params.get("subject_token_type")).toBe("urn:ietf:params:oauth:token-type:jwt")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("computes refresh lead time safely", () => {
    expect(nextRefreshDelayMs(3600)).toBe(3300_000)
    expect(nextRefreshDelayMs(120)).toBe(90_000)
    expect(nextRefreshDelayMs(20)).toBe(30_000)
  })

  test("runtime refreshes token and notifies registered MCP reloaders", async () => {
    const dir = mkdtempSync(join(tmpdir(), "loom-bot-rt-"))
    const tokenFile = join(dir, "token")
    writeFileSync(tokenFile, "k8s-token-v1", "utf8")

    let calls = 0
    let scheduledFn: (() => void) | undefined
    let scheduledDelay = 0
    let reloads = 0

    const runtime = createLoomBotRuntime(
      {
        baseUrl: "http://loom.local:7777",
        clientId: "mlody",
        tokenFile,
        toolset: "coding",
        mcpName: "loom",
      },
      {
        fetchImpl: (async () => {
          calls++
          return new Response(JSON.stringify({ access_token: `loom-jwt-${calls}`, expires_in: 3600 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          })
        }) as typeof fetch,
        setTimeoutImpl: ((fn: () => void, ms?: number) => {
          scheduledFn = fn
          scheduledDelay = ms ?? 0
          return 1 as unknown as ReturnType<typeof setTimeout>
        }) as typeof setTimeout,
        clearTimeoutImpl: (() => {}) as typeof clearTimeout,
      },
    )

    try {
      const detach = runtime.addReloader(async () => {
        reloads++
      })
      await runtime.ensureReady()
      expect(runtime.token()).toBe("loom-jwt-1")
      expect(runtime.mcpUrl).toBe("http://loom.local:7777/mcp?toolset=coding")
      expect(scheduledDelay).toBe(3300_000)
      expect(reloads).toBe(0)

      writeFileSync(tokenFile, "k8s-token-v2", "utf8")
      scheduledFn?.()
      await new Promise((resolve) => setTimeout(resolve, 20))

      expect(runtime.token()).toBe("loom-jwt-2")
      expect(reloads).toBe(1)
      detach()
    } finally {
      runtime.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
