export const initial = { enabled: false, users: "", channels: "", agent: "", allowAttachmentOnly: true, revision: 0 }

export function ids(value) {
  return [...new Set(value.trim().split(/[\s,]+/).filter(Boolean))]
}

export function validate(input, stored, env = {}) {
  if (input.revision !== stored.revision) throw new Error("Settings changed. Reload before saving.")
  if (input.allowAttachmentOnly !== undefined && typeof input.allowAttachmentOnly !== "boolean") {
    throw new Error("Allow attachment-only messages must be a boolean.")
  }
  const users = ids(input.users)
  const channels = ids(input.channels)
  if (users.some(id => !/^[UW][A-Z0-9]+$/.test(id))) throw new Error("Users: enter Slack member IDs starting with U or W.")
  if (channels.some(id => !/^[CGD][A-Z0-9]+$/.test(id))) throw new Error("Channels: enter Slack channel or DM IDs starting with C, G, or D.")
  if (input.enabled && !users.length) throw new Error("Add at least one allowed Slack member.")
  const envOnly = env.SLACK_TOKENS_FROM_ENV === "1" || env.SLACK_TOKENS_FROM_ENV === "true"
  const next = {
    enabled: input.enabled, users: users.join(", "), channels: channels.join(", "),
    agent: input.agent.trim(),
    allowAttachmentOnly: input.allowAttachmentOnly ?? stored.allowAttachmentOnly ?? initial.allowAttachmentOnly,
    revision: stored.revision + 1,
    appToken: envOnly ? "" : (input.appToken?.trim() || stored.appToken || ""),
    botToken: envOnly ? "" : (input.botToken?.trim() || stored.botToken || ""),
  }
  if (!envOnly) {
    for (const [field, prefix, variable] of [["appToken", "xapp-", "SLACK_APP_TOKEN"], ["botToken", "xoxb-", "SLACK_BOT_TOKEN"]]) {
      const token = next[field] || env[variable]
      if ((input.enabled || token) && !token?.startsWith(prefix)) throw new Error(`Provide a ${prefix} token or set ${variable} on the OpenCode service.`)
    }
  }
  return next
}

export function isDirectMessage(channel) {
  return typeof channel === "string" && /^D[A-Z0-9]+$/.test(channel)
}

export function allowsChannel(config, channel) {
  const channels = ids(config.channels)
  return config.enabled && /^[CGD][A-Z0-9]+$/.test(channel) &&
    (!channels.length || channels.includes(channel))
}

export function allows(config, user, channel) {
  return allowsChannel(config, channel) && ids(config.users).includes(user)
}
