import { createHash } from "node:crypto"

export function stableID(key: string) {
  return createHash("sha256").update(key).digest("hex").slice(0, 32)
}

// Linear accepts a client-generated UUIDv4 as the activity ID.
function activityID(key: string) {
  const bytes = Buffer.from(stableID(key), "hex")
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return bytes.toString("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5")
}

export async function publish(token: string, thread: string, type: string, body: string, key: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(6000)
  async function graphql(query: string, variables: object) {
    const response = await fetch("https://api.linear.app/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      body: JSON.stringify({ query, variables }),
    })
    if (!response.ok && response.status !== 400) throw new Error(`Linear activity: HTTP ${response.status}`)
    return await response.json() as { data?: { agentActivityCreate?: { success: boolean }; agentActivity?: { id: string } } }
  }
  const id = activityID(`${thread}:${key}`)
  const result = await graphql("mutation Publish($input: AgentActivityCreateInput!) { agentActivityCreate(input: $input) { success } }",
    { input: { id, agentSessionId: thread, content: { type, body } } })
  if (result.data?.agentActivityCreate?.success) return
  // A previous attempt may have committed before its response reached us.
  const existing = await graphql("query Existing($id: String!) { agentActivity(id: $id) { id } }", { id })
  if (existing.data?.agentActivity?.id !== id) throw new Error("Linear rejected the activity")
}
