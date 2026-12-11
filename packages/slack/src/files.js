import { readFile, realpath, stat } from "node:fs/promises"
import { basename } from "node:path"

export const MAX_INCOMING_FILE_BYTES = 20 * 1024 * 1024
export const MAX_OUTGOING_FILE_BYTES = 50 * 1024 * 1024
export const MAX_FILES_PER_MESSAGE = 10
export const MAX_TEXT_ATTACHMENT_BYTES = 200 * 1024

const isSlackHost = hostname => hostname === "slack.com" || hostname.endsWith(".slack.com")

function parseHttpsUrl(raw, requireSlackHost = false) {
  if (!URL.canParse(raw)) throw new Error("Invalid Slack file URL.")
  const url = new URL(raw)
  if (url.protocol !== "https:") throw new Error("Slack file URL must use HTTPS.")
  if (requireSlackHost && !isSlackHost(url.hostname)) throw new Error("Unexpected Slack file host.")
  return url
}

function normalizeMime(value) {
  if (typeof value !== "string") return ""
  const mime = value.split(";")[0].trim().toLowerCase()
  return /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(mime) ? mime : ""
}

function expectsHtml(expectedMime, filename = "") {
  const mime = normalizeMime(expectedMime)
  return mime === "text/html" || /\.(?:html?|xhtml)$/i.test(filename)
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`
  return `${bytes} B`
}

function pickMime(fileMime, responseMime) {
  const first = normalizeMime(fileMime)
  const second = normalizeMime(responseMime)
  if (first && first !== "application/octet-stream") return first
  return second || first || "application/octet-stream"
}

export function isModelMediaMime(mime) {
  const clean = normalizeMime(mime)
  if (!clean) return false
  if (clean === "application/pdf") return true
  if (clean === "image/svg+xml") return false
  return /^(?:image|audio|video)\//.test(clean)
}

function isTextMime(mime) {
  const clean = normalizeMime(mime)
  return clean.startsWith("text/") || [
    "application/json",
    "application/ld+json",
    "application/xml",
    "application/javascript",
    "application/x-javascript",
    "application/typescript",
    "application/x-sh",
    "application/x-yaml",
    "application/yaml",
    "application/toml",
    "application/sql",
    "image/svg+xml",
  ].includes(clean)
}

function decodeTextAttachment(bytes, mime) {
  if (!bytes.length || bytes.length > MAX_TEXT_ATTACHMENT_BYTES) return null
  if (bytes.includes(0)) return null
  const textMime = isTextMime(mime)
  if (!textMime && normalizeMime(mime) !== "application/octet-stream") return null
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

export function normalizeSlackFiles(files) {
  if (!Array.isArray(files)) return []
  return files.filter(file =>
    file && typeof file === "object" && !Array.isArray(file) &&
    (file.id || file.name || file.title || file.url_private_download || file.url_private))
}

async function readBoundedBytes(response, maxBytes, signal) {
  const lengthHeader = response.headers.get("content-length")
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader)
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel?.().catch(() => {})
      throw new Error(`exceeds ${formatBytes(maxBytes)} limit`)
    }
  }
  if (!response.body) return Buffer.alloc(0)
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  try {
    while (true) {
      signal?.throwIfAborted?.()
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel().catch(() => {})
        throw new Error(`exceeds ${formatBytes(maxBytes)} limit`)
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock?.()
  }
  return Buffer.concat(chunks, total)
}

export async function slackDownload(rawUrl, token, signal, { maxBytes = MAX_INCOMING_FILE_BYTES, expectedMime, filename } = {}) {
  let url = parseHttpsUrl(rawUrl, true)
  const timeout = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(20000)])
  let response
  for (let hop = 0; hop < 5; hop++) {
    const headers = isSlackHost(url.hostname) ? { authorization: `Bearer ${token}` } : {}
    response = await fetch(url, { method: "GET", redirect: "manual", headers, signal: timeout })
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location")
      await response.body?.cancel?.().catch(() => {})
      if (!location) throw new Error(`HTTP ${response.status} redirect without location`)
      url = parseHttpsUrl(new URL(location, url).href, false)
      continue
    }
    break
  }
  if (!response || (response.status >= 300 && response.status < 400)) {
    throw new Error("Too many redirects while downloading Slack file.")
  }
  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error(`HTTP ${response.status}`)
  }
  const responseMime = normalizeMime(response.headers.get("content-type"))
  if (responseMime === "text/html" && !expectsHtml(expectedMime, filename)) {
    await response.body?.cancel?.().catch(() => {})
    throw new Error("Slack refused file download (check files:read scope)")
  }
  const bytes = await readBoundedBytes(response, maxBytes, timeout)
  return { bytes, mime: responseMime || normalizeMime(expectedMime) || "application/octet-stream" }
}

export async function slackUpload(rawUrl, bytes, signal) {
  const url = parseHttpsUrl(rawUrl, true)
  const timeout = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(30000)])
  const response = await fetch(url, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
    signal: timeout,
  })
  if (!response.ok) throw new Error(`Slack file upload failed: HTTP ${response.status}`)
}

export async function collectPromptFiles(rawFiles, download, signal) {
  const list = normalizeSlackFiles(rawFiles)
  const files = []
  const notes = []
  if (list.length > MAX_FILES_PER_MESSAGE) {
    notes.push(`[Attachments omitted: only the first ${MAX_FILES_PER_MESSAGE} of ${list.length} files were processed]`)
  }
  for (const file of list.slice(0, MAX_FILES_PER_MESSAGE)) {
    signal?.throwIfAborted?.()
    const name = String(file.name || file.title || file.id || "attachment")
    const url = file.url_private_download || file.url_private
    if (["tombstone", "hidden_by_limit", "external"].includes(file.mode) || !url) {
      notes.push(`[Attachment omitted: ${name} (${file.mode || "unavailable"})]`)
      continue
    }
    if (typeof file.size === "number" && file.size > MAX_INCOMING_FILE_BYTES) {
      notes.push(`[Attachment omitted: ${name} (${formatBytes(file.size)} exceeds ${formatBytes(MAX_INCOMING_FILE_BYTES)} limit)]`)
      continue
    }
    if (file.size === 0) {
      notes.push(`[Attachment omitted: ${name} (empty file)]`)
      continue
    }
    try {
      const downloaded = await download(url, signal, { maxBytes: MAX_INCOMING_FILE_BYTES, expectedMime: file.mimetype, filename: name })
      const bytes = Buffer.from(downloaded.bytes)
      if (!bytes.length) {
        notes.push(`[Attachment omitted: ${name} (empty file)]`)
        continue
      }
      const mime = pickMime(file.mimetype, downloaded.mime)
      files.push({
        uri: `data:${mime};base64,${bytes.toString("base64")}`,
        source: { type: "inline" },
        name,
      })
    } catch (error) {
      if (signal?.aborted) throw error
      notes.push(`[Attachment unavailable: ${name} (${error.message})]`)
    }
  }
  return { files, notes }
}

export async function collectThreadFiles(rawMessages, download, signal) {
  const messages = []
  const attachments = []
  let fileCount = 0
  let totalBytes = 0

  for (const message of rawMessages) {
    const entry = {
      ts: message.ts,
      author: message.user ?? message.bot_id,
      text: message.text ?? "",
    }
    const rawFiles = normalizeSlackFiles(message.files)
    if (rawFiles.length) {
      entry.files = []
      for (const file of rawFiles) {
        signal?.throwIfAborted?.()
        const name = String(file.name || file.title || file.id || "attachment")
        const mimeHint = normalizeMime(file.mimetype) || "application/octet-stream"
        const url = file.url_private_download || file.url_private
        if (fileCount >= MAX_FILES_PER_MESSAGE) {
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, status: "skipped", reason: `exceeds ${MAX_FILES_PER_MESSAGE} files per page limit` })
          continue
        }
        if (["tombstone", "hidden_by_limit", "external"].includes(file.mode) || !url) {
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, status: "skipped", reason: file.mode || "unavailable" })
          continue
        }
        if (typeof file.size === "number" && (file.size > MAX_INCOMING_FILE_BYTES || totalBytes + file.size > MAX_INCOMING_FILE_BYTES)) {
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, size: file.size, status: "skipped", reason: `exceeds ${formatBytes(MAX_INCOMING_FILE_BYTES)} limit` })
          continue
        }
        if (file.size === 0) {
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, size: 0, status: "skipped", reason: "empty file" })
          continue
        }
        try {
          const remaining = MAX_INCOMING_FILE_BYTES - totalBytes
          const downloaded = await download(url, signal, { maxBytes: remaining, expectedMime: file.mimetype, filename: name })
          const bytes = Buffer.from(downloaded.bytes)
          if (!bytes.length) {
            entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, size: 0, status: "skipped", reason: "empty file" })
            continue
          }
          const mime = pickMime(file.mimetype, downloaded.mime)
          if (isModelMediaMime(mime)) {
            fileCount++
            totalBytes += bytes.length
            attachments.push({ type: "file", uri: `data:${mime};base64,${bytes.toString("base64")}`, mime, name })
            entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mime, size: bytes.length, status: "attached" })
            continue
          }
          const decoded = decodeTextAttachment(bytes, mime)
          if (decoded !== null) {
            fileCount++
            totalBytes += bytes.length
            attachments.push({ type: "text", text: `--- Attachment: ${name} (${mime}) ---\n${decoded}` })
            entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mime, size: bytes.length, status: "attached" })
            continue
          }
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mime, size: bytes.length, status: "skipped", reason: `unsupported preview format (${mime})` })
        } catch (error) {
          if (signal?.aborted) throw error
          entry.files.push({ ...(file.id ? { id: file.id } : {}), name, mimetype: mimeHint, status: "skipped", reason: error.message })
        }
      }
    }
    messages.push(entry)
  }

  return { messages, attachments }
}

export async function uploadLocalFiles({ filePaths, channel, ts, text, call, upload, authorizeFile, signal }) {
  if (!Array.isArray(filePaths) || !filePaths.length) throw new Error("Provide at least one file path.")
  if (filePaths.length > MAX_FILES_PER_MESSAGE) throw new Error(`Upload at most ${MAX_FILES_PER_MESSAGE} files per message.`)

  const prepared = []
  for (const rawPath of filePaths) {
    signal?.throwIfAborted?.()
    if (typeof rawPath !== "string" || !rawPath.trim()) throw new Error("Each file path must be a non-empty string.")
    let resolved
    try { resolved = await realpath(rawPath) }
    catch { throw new Error(`File not found: ${rawPath}`) }
    const info = await stat(resolved)
    if (!info.isFile()) throw new Error(`Not a regular file: ${rawPath}`)
    if (info.size === 0) throw new Error(`Cannot upload empty file: ${rawPath}`)
    if (info.size > MAX_OUTGOING_FILE_BYTES) {
      throw new Error(`File exceeds ${formatBytes(MAX_OUTGOING_FILE_BYTES)} Slack upload limit: ${rawPath}`)
    }
    await authorizeFile?.(resolved)
    const bytes = await readFile(resolved)
    if (!bytes.length) throw new Error(`Cannot upload empty file: ${rawPath}`)
    prepared.push({ path: resolved, filename: basename(resolved), bytes })
  }

  const uploaded = []
  for (const file of prepared) {
    signal?.throwIfAborted?.()
    const ticket = await call("files.getUploadURLExternal", { filename: file.filename, length: file.bytes.length })
    if (!ticket?.upload_url || !ticket?.file_id) throw new Error(`Slack did not return an upload URL for ${file.filename}.`)
    await upload(ticket.upload_url, file.bytes, signal)
    uploaded.push({ id: ticket.file_id, title: file.filename })
  }

  const completed = await call("files.completeUploadExternal", {
    files: uploaded,
    channel_id: channel,
    ...(ts ? { thread_ts: ts } : {}),
    ...(text ? { initial_comment: text } : {}),
  })
  const share = completed?.files?.[0]?.shares
  const postedTs = share?.public?.[channel]?.[0]?.ts ?? share?.private?.[channel]?.[0]?.ts ?? null
  return { count: uploaded.length, ts: postedTs }
}
