import { lexer } from "marked"

const escape = text => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")

// For workspaces that decline a Markdown block, emit Slack's older text dialect.
// Escape user/model text first. Only the link case below may construct Slack's <url|label> syntax.
export function mrkdwn(markdown) {
  function render(token) {
    const children = () => token.tokens ? token.tokens.map(render).join("") : escape(token.text ?? "")
    switch (token.type) {
      case "strong": return `*${children()}*`
      case "em": return `_${children()}_`
      case "del": return `~${children()}~`
      case "heading": return `*${children()}*\n\n`
      case "codespan": return "`" + escape(token.text) + "`"
      case "code": return "```\n" + escape(token.text) + "\n```\n"
      case "table": return "```\n" + escape(token.raw.trimEnd()) + "\n```\n"
      case "blockquote": return children().trimEnd().split("\n").map(line => `> ${line}`).join("\n") + "\n"
      case "br": return "\n"
      case "hr": return "\n────\n"
      case "space": return token.raw
      case "checkbox": return token.checked ? "☑ " : "☐ "
      case "list": return "\n" + token.items.map((item, index) => {
        const prefix = token.ordered ? `${token.start + index}.` : "•"
        return `${prefix} ${item.tokens.map(render).join("").trim().replaceAll("\n", "\n  ")}`
      }).join("\n") + "\n"
      case "image":
      case "link": {
        const label = children().replaceAll("|", "¦")
        try {
          const url = new URL(token.href)
          if (["https:", "http:", "mailto:"].includes(url.protocol)) return `<${escape(url.href.replaceAll("|", "%7C"))}|${label || "Link"}>`
        } catch { /* Relative links have no Slack destination. */ }
        return `${label} (${escape(token.href)})`
      }
      default: return children()
    }
  }
  return lexer(markdown).map(render).join("").trim()
}
