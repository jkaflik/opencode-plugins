import { describe, expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { OpenBaoClient, redactSecrets, runWithSecrets, sanitizeSecretPath, type RequestFn } from "./index.ts"

describe("openbao", () => {
  test("sanitizes secret paths and rejects traversal", () => {
    expect(sanitizeSecretPath("/agents/mlody/github/")).toBe("agents/mlody/github")
    expect(() => sanitizeSecretPath("../etc/passwd")).toThrow()
    expect(() => sanitizeSecretPath("agents/../other")).toThrow()
    expect(() => sanitizeSecretPath("")).toThrow()
  })

  test("redacts raw, URL-encoded, and base64 secret values", () => {
    const secret = "ghp_Super+Secret/123="
    const b64 = Buffer.from(secret, "utf8").toString("base64")
    const enc = encodeURIComponent(secret)
    const redacted = redactSecrets(`raw=${secret} enc=${enc} b64=${b64}`, [secret])
    expect(redacted).toBe("raw=[REDACTED] enc=[REDACTED] b64=[REDACTED]")
  })

  test("authenticates via Kubernetes login, caches token, retries on 403, and checkKv2 returns field names only", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openbao-test-"))
    const tokenFile = join(dir, "token")
    writeFileSync(tokenFile, "k8s.jwt.v1\n", "utf8")

    let logins = 0
    let dataReads = 0
    let sawServerName: string | undefined

    const mockRequest: RequestFn = async (req) => {
      sawServerName = req.tlsServerName
      if (req.url.endsWith("/v1/auth/kubernetes/login")) {
        logins++
        const body = JSON.parse(req.body ?? "{}") as { role: string; jwt: string }
        expect(body.role).toBe("mlody")
        expect(body.jwt).toBe("k8s.jwt.v1")
        return {
          status: 200,
          body: JSON.stringify({ auth: { client_token: `bao-tok-${logins}`, lease_duration: 3600 } }),
        }
      }
      if (req.url.endsWith("/v1/secret/data/agents/mlody/github")) {
        dataReads++
        if (dataReads === 2) {
          return { status: 403, body: '{"errors":["permission denied"]}' }
        }
        return {
          status: 200,
          body: JSON.stringify({
            data: {
              data: { token: "ghp_top_secret_value", user: "mlody26" },
              metadata: { version: 3 },
            },
          }),
        }
      }
      return { status: 404, body: "{}" }
    }

    try {
      const client = new OpenBaoClient(
        {
          addr: "https://openbao.openbao.svc.cluster.local:8200",
          tlsServerName: "openbao.kaflik.tech",
          role: "mlody",
          tokenFile,
          authMount: "kubernetes",
          mount: "secret",
        },
        { request: mockRequest },
      )

      const check = await client.checkKv2("agents/mlody/github")
      expect(sawServerName).toBe("openbao.kaflik.tech")
      expect(check).toEqual({
        mount: "secret",
        path: "agents/mlody/github",
        version: 3,
        fields: ["token", "user"],
      })
      expect(JSON.stringify(check)).not.toContain("ghp_top_secret_value")
      expect(logins).toBe(1)

      // Trigger 403 -> automatic re-login retry
      const read = await client.readKv2("agents/mlody/github")
      expect(read.data.token).toBe("ghp_top_secret_value")
      expect(logins).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test("runWithSecrets injects env var into command and redacts accidental output leakage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openbao-run-"))
    const tokenFile = join(dir, "token")
    writeFileSync(tokenFile, "k8s.jwt.run", "utf8")

    const mockRequest: RequestFn = async (req) => {
      if (req.url.endsWith("/v1/auth/kubernetes/login")) {
        return { status: 200, body: JSON.stringify({ auth: { client_token: "bao-tok", lease_duration: 3600 } }) }
      }
      return {
        status: 200,
        body: JSON.stringify({ data: { data: { token: "super_secret_token_999" }, metadata: { version: 1 } } }),
      }
    }

    try {
      const client = new OpenBaoClient(
        {
          addr: "https://openbao.local:8200",
          role: "mlody",
          tokenFile,
          authMount: "kubernetes",
          mount: "secret",
        },
        { request: mockRequest },
      )

      const res = await runWithSecrets(client, {
        secrets: { GH_TOKEN: { path: "agents/mlody/github", field: "token" } },
        command: 'printf "len=%d leaked=%s\n" "${#GH_TOKEN}" "$GH_TOKEN"; printf "err=%s\n" "$GH_TOKEN" >&2',
        cwd: dir,
      })

      expect(res.exitCode).toBe(0)
      expect(res.stdout).toContain("len=22")
      expect(res.stdout).toContain("leaked=[REDACTED]")
      expect(res.stdout).not.toContain("super_secret_token_999")
      expect(res.stderr).toContain("err=[REDACTED]")
      expect(res.stderr).not.toContain("super_secret_token_999")
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
