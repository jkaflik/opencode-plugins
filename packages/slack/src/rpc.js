import { Rpc } from "@opencode/plugin/rpc"

const str = { type: "string" }, bool = { type: "boolean" }, revision = { type: "integer" }
function object(properties, required = Object.keys(properties)) {
  return { type: "object", properties, required, additionalProperties: false }
}
const settings = { users: str, channels: str, agent: str, enabled: bool, allowAttachmentOnly: bool, revision }
const requiredSettings = ["users", "channels", "agent", "enabled", "revision"]
const view = object({ ...settings, hasAppToken: bool, hasBotToken: bool, status: str })
export const Slack = Rpc.define({
  id: "slack-socket",
  methods: {
    settings: { input: object({}), output: view },
    save: {
      input: object({ ...settings, appToken: str, botToken: str }, requiredSettings),
      output: view, errors: { invalid: object({}) },
    },
  },
  events: {},
})
