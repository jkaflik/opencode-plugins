const USUAL = [
  [1, 1],
  [5, 4],
  [4, 3],
  [3, 2],
  [16, 9],
  [21, 9],
].flatMap(([long, short]) => [
  [long, short],
  [short, long],
])

/**
 * The proportions of a size such as "1360x768". OpenCode makes it from 16:9 and rounds each side to 16 pixels, so
 * usual proportions within that error are what somebody meant.
 */
export function shapeOf(size: unknown): readonly [number, number] | undefined {
  const [, width, height] = (/^(\d+)x(\d+)$/.exec(String(size)) ?? []).map(Number)
  if (!width || !height) return undefined
  const [long, short] = USUAL.find(([a, b]) => Math.abs((width * b) / (height * a) - 1) < 0.03) ?? [width, height]
  return [long, short]
}

const AREA = 1254 * 1254

/** The prompt with the size in words. The ChatGPT backend draws at one area and learns the shape only from there. */
export function withShape(prompt: unknown, size: unknown) {
  const shape = shapeOf(size)
  if (!shape) return prompt
  const [long, short] = shape
  const width = Math.round(Math.sqrt((AREA * long) / short))
  const height = Math.round(Math.sqrt((AREA * short) / long))
  return `${prompt} Generate the image with a width of ${width} pixels and a height of ${height} pixels (${long}:${short} aspect ratio).`
}
