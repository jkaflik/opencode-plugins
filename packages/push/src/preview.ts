const longest = 180

/** The beginning of an answer as plain lines, short enough for a notification. */
export function preview(markdown: string) {
  const text = markdown
    // Code, and cards that apps draw from it, say nothing in one line. The last one may be cut off.
    .replace(/^ {0,3}(```|~~~)[\s\S]*?(^ {0,3}\1.*$|$(?![\s\S]))/gm, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/<\/?[a-z][^>]*>/gi, " ")
    .replace(/^\s*\|?(\s*:?-+:?\s*\|)+\s*:?-*:?\s*$/gm, " ")
    .replace(/^\s*([-*_]\s*){3,}$/gm, " ")
    .replace(/^\s*(#{1,6}|>)\s+/gm, "")
    .replace(/^\s*[-*+]\s+(\[[ x]\]\s+)?/gim, "• ")
    .replace(/(\*\*|__|~~|`)(.+?)\1/g, "$2")
    .replace(/(^|[^\p{L}\p{N}*_])([*_])(?=\S)(.+?)\2(?![\p{L}\p{N}])/gu, "$1$3")
    .replace(/[^\S\n]*\|[^\S\n]*/g, " ")
    .split("\n")
    .map(line => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n")
  if (text.length <= longest) return text
  const cut = text.slice(0, longest)
  const word = Math.max(cut.lastIndexOf(" "), cut.lastIndexOf("\n"))
  return `${cut.slice(0, word > longest / 2 ? word : longest).replace(/[\s,;:.–-]+$/, "")}…`
}
