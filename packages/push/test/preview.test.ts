import { expect, test } from "bun:test"
import { preview } from "../src/preview"

test("turns Markdown into plain lines", () => {
  expect(preview("## Plan\n\n- **Zakopane** i [Morskie Oko](https://a.pl)\n1. `bilety` ~~drogie~~\n\n> cytat _ważny_")).toBe(
    "Plan\n• Zakopane i Morskie Oko\n1. bilety drogie\ncytat ważny",
  )
  expect(preview("Gotowe.\n\n```automation\n{\"name\": \"x\"}\n```\n\nCoś jeszcze?")).toBe("Gotowe.\nCoś jeszcze?")
  expect(preview("Oto kod:\n```js\nconst a = 1")).toBe("Oto kod:")
  expect(preview("| Dzień | Danie |\n|---|:-:|\n| pon | zupa |")).toBe("Dzień Danie\npon zupa")
  expect(preview("- [x] mleko\n- [ ] chleb\n\n---\n\nRazem")).toBe("• mleko\n• chleb\nRazem")
  expect(preview("![Kot](a.png) snake_case_name 2 * 3 * 4")).toBe("Kot snake_case_name 2 * 3 * 4")
})

test("cuts a long answer at a word", () => {
  const text = preview("Bardzo długa odpowiedź, ".repeat(20))
  expect(text.length).toBeLessThanOrEqual(181)
  expect(text).toEndWith(" Bardzo…")
})
