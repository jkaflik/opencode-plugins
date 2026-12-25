import { describe, expect, test } from "bun:test"
import { refusalFor } from "../src/refusal"

// 14:00 in Warsaw, in winter.
const now = new Date("2026-12-31T13:00:00Z")
const seconds = (iso: string) => Date.parse(iso) / 1000
const message = (...args: Parameters<typeof refusalFor>) => refusalFor(args[0], args[1], now)?.message

describe("when the ChatGPT limit renews", () => {
  const limit = (error: object, headers?: Record<string, string>) =>
    message("connection", {
      status: 429,
      body: { error: { type: "usage_limit_reached", ...error } },
      headers: new Headers(headers),
    })

  test("in Warsaw time, with the day only when it isn't near", () => {
    expect(limit({ resets_at: seconds("2026-12-31T17:40:00Z") })).toBe(
      "Wykorzystano limit konta ChatGPT. Odnowi się dziś o 18:40.",
    )
    expect(limit({ resets_at: seconds("2026-12-31T23:05:00Z") })).toBe(
      "Wykorzystano limit konta ChatGPT. Odnowi się jutro o 00:05.",
    )
    expect(limit({ resets_at: seconds("2027-01-04T08:00:00Z") })).toBe(
      "Wykorzystano limit konta ChatGPT. Odnowi się 4 stycznia o 09:00.",
    )
  })

  test("also as a number an app can read", async () => {
    const at = seconds("2026-12-31T17:40:00Z")
    const body = { error: { type: "usage_limit_reached", resets_at: at } }
    const answer = refusalFor("connection", { status: 429, body }, now)!.response()
    expect(await answer.json()).toMatchObject({ error: { code: "insufficient_quota", resets_at: at } })
  })

  test("from whichever field says it", () => {
    expect(limit({ resets_in_seconds: 3600 })).toEndWith("Odnowi się dziś o 15:00.")
    expect(limit({}, { "retry-after": "7200" })).toEndWith("Odnowi się dziś o 16:00.")
    expect(limit({ resets_at: 1, resets_in_seconds: 60 })).toEndWith("Odnowi się dziś o 14:01.")
  })

  test("and nothing made up when none does", () => {
    const unknown = "Wykorzystano limit konta ChatGPT. Spróbuj ponownie później."
    expect(limit({})).toBe(unknown)
    expect(limit({ resets_at: "soon", resets_in_seconds: -5 }, { "retry-after": "Thu, 31 Dec 2026 15:00:00 GMT" })).toBe(
      unknown,
    )
    // Milliseconds where seconds belong would land in the year 58000.
    expect(limit({ resets_at: Date.parse("2027-01-04T08:00:00Z") })).toBe(unknown)
  })
})

describe("what a Console key's refusal says", () => {
  const cases: [string, Parameters<typeof refusalFor>[1], number, string][] = [
    [
      "the whole budget is used up",
      {
        status: 429,
        body: {
          type: "error",
          error: { type: "BudgetLimitError", message: "Budget reached" },
          metadata: { coverage: "all", resetsAt: "2027-01-01T00:00:00.000Z" },
        },
      },
      429,
      "Wykorzystano limit wydatków na modele. Odnowi się jutro o 01:00.",
    ],
    [
      "this model's budget is used up",
      {
        status: 429,
        body: {
          type: "error",
          error: { type: "BudgetLimitError" },
          metadata: { coverage: "models", resetsAt: "2027-01-01T00:00:00.000Z" },
        },
      },
      429,
      "Wykorzystano limit wydatków na ten model. Odnowi się jutro o 01:00. Możesz wybrać inny.",
    ],
    [
      "the balance is empty",
      { status: 402, body: { type: "error", error: { type: "CreditLimitExceeded" } } },
      429,
      "Skończyły się środki na modele. Daj znać administratorowi.",
    ],
    [
      "OpenAI's own quota is empty",
      { status: 429, body: { error: { code: "insufficient_quota" } } },
      429,
      "Skończyły się środki na modele. Daj znać administratorowi.",
    ],
    [
      "the key was revoked",
      { status: 401, body: { error: { message: "Invalid API key" } } },
      503,
      "Twój klucz do tego modelu przestał działać. Daj znać administratorowi.",
    ],
    [
      "the key may not use the model",
      { status: 403, body: { error: { message: "Forbidden" } } },
      404,
      "Ten model nie jest dostępny. Wybierz inny z listy.",
    ],
  ]
  for (const [name, failure, status, text] of cases)
    test(name, () => {
      const refusal = refusalFor("key", failure, now)!
      expect(refusal.message).toBe(text)
      expect(refusal.status).toBe(status)
      expect(refusal.response().headers.get("x-should-retry")).toBe("false")
    })
})

test("failures that OpenCode handles itself aren't touched", () => {
  const errors = [
    { status: 400, body: { error: { code: "context_length_exceeded" } } },
    { status: 400, body: { error: { message: "Invalid 'tools'" } } },
    { status: 429, body: { error: { code: "rate_limit_exceeded" } } },
    { status: 500, body: { error: { code: "server_error" } } },
    { status: 502, body: {} },
    { body: { type: "error", code: "server_is_overloaded" } },
    { body: { type: "response.failed", response: { error: { code: "invalid_prompt" } } } },
  ]
  for (const error of errors)
    for (const type of ["connection", "key"] as const) expect(refusalFor(type, error, now)).toBeUndefined()
})

test("one account's codes mean nothing for the other", () => {
  expect(refusalFor("key", { status: 429, body: { error: { type: "usage_limit_reached" } } }, now)).toBeUndefined()
  expect(refusalFor("connection", { status: 429, body: { error: { type: "BudgetLimitError" } } }, now)).toBeUndefined()
})
