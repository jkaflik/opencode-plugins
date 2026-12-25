import { Rpc } from "@opencode/plugin/rpc"

const text = { type: "string", minLength: 1, maxLength: 2000 } as const
const nothing = { type: "object", properties: {}, additionalProperties: false } as const

/** What an app calls to get notifications: `POST /api/rpc/push/<method>`. */
export const Push = Rpc.define({
  id: "push",
  methods: {
    /** The key a browser needs to subscribe. */
    key: {
      input: nothing,
      output: {
        type: "object",
        properties: { publicKey: text },
        required: ["publicKey"],
        additionalProperties: false,
      },
    },
    /** Registers a browser, or renews what is known about it. */
    subscribe: {
      input: {
        type: "object",
        properties: {
          endpoint: text,
          p256dh: text,
          auth: text,
          /** A page of the app, where `{sessionID}` stands for the conversation. */
          page: text,
          lang: text,
          /** Whether to show the title and the beginning of the answer, or only that something is ready. */
          content: { type: "boolean" },
          /** The words of a notification, in the person's language. */
          texts: {
            type: "object",
            properties: { ready: text, failed: text, waiting: text, test: text },
            required: ["ready", "failed", "waiting", "test"],
            additionalProperties: false,
          },
        },
        required: ["endpoint", "p256dh", "auth", "page", "lang", "content", "texts"],
        additionalProperties: false,
      },
      output: nothing,
    },
    unsubscribe: {
      input: {
        type: "object",
        properties: { endpoint: text },
        required: ["endpoint"],
        additionalProperties: false,
      },
      output: nothing,
    },
    /** Sends a notification to one browser right away, so the person can see that it works. */
    test: {
      input: {
        type: "object",
        properties: { endpoint: text },
        required: ["endpoint"],
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: { result: { enum: ["sent", "gone"] } },
        required: ["result"],
        additionalProperties: false,
      },
    },
    /** The person has a permission request or a question in front of them, so nothing has to tell them about it. */
    seen: {
      input: {
        type: "object",
        properties: { requestID: text },
        required: ["requestID"],
        additionalProperties: false,
      },
      output: nothing,
    },
  },
  events: {},
})
