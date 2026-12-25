import { describe, expect, test } from "bun:test"
import { shapeOf, withShape } from "../src/shape"

describe("the shape of a picture", () => {
  test.each([
    ["1024x1024", [1, 1], "1254 pixels and a height of 1254"],
    ["1360x768", [16, 9], "1672 pixels and a height of 941"],
    ["768x1360", [9, 16], "941 pixels and a height of 1672"],
    ["1536x1024", [3, 2], "1536 pixels and a height of 1024"],
    ["1184x880", [4, 3], "1448 pixels and a height of 1086"],
    ["2000x1000", [2000, 1000], "1773 pixels and a height of 887"],
  ] as const)("of %s", (size, shape, words) => {
    expect(shapeOf(size)).toEqual(shape)
    expect(withShape("Borsuk.", size)).toBe(
      `Borsuk. Generate the image with a width of ${words} pixels (${shape.join(":")} aspect ratio).`,
    )
  })

  test.each([undefined, "auto", "0x5", "wide"])("isn't known from %p", size => {
    expect(withShape("Borsuk.", size)).toBe("Borsuk.")
  })
})
