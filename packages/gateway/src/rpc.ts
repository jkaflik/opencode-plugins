import { Rpc } from "@opencode/plugin/rpc"

const text = { type: "string", minLength: 1, maxLength: 4000 } as const
const input = (properties: Record<string, object>) =>
  ({ type: "object", properties, required: Object.keys(properties), additionalProperties: false }) as const
const anything = { type: "object" } as const
const reason = { type: "object", properties: { message: { type: "string" } }, required: ["message"] } as const

/**
 * What the admin's app calls: `POST /api/rpc/gateway/<method>`. Whoever can reach this OpenCode is the admin, because
 * the instance is theirs. A key only goes in: nothing here gives one back.
 */
export const Admin = Rpc.define({
  id: "gateway",
  methods: {
    /** The settings, the accounts, the models that can be sources and how the sources are doing. */
    overview: { input: input({}), output: anything },
    /** Replaces the settings that have this version. */
    save: {
      input: input({ version: text, settings: anything }),
      output: anything,
      errors: { changed: reason, invalid: reason },
    },
    /** Asks a source for one word. */
    check: { input: input({ source: text }), output: anything },
    /** Saves a key everyone shares, unless its provider rejects it. */
    setKey: { input: input({ key: text, value: text }), output: anything },
    removeKey: { input: input({ key: text }), output: anything },
  },
  events: {},
})
