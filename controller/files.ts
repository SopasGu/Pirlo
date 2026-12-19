// What a run may hand back besides text: a few files the agent's code saved, such as an image or a
// report. The runner in the sandbox collects them; this checks them again, because the code runs in
// the runner's own process and could write any result it likes.

export const OUTPUT_LIMIT = 4000
export const FILE_COUNT = 5
export const FILE_BYTES = 3 * 1024 * 1024

export interface RunFile { name: string, type: string, size: number, data: string }

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/

// The type comes from the bytes, never from the name or from the code's say-so.
const SIGNATURES: Array<[string, number[], number?]> = [
  ["image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]],
  ["image/jpeg", [0xff, 0xd8, 0xff]],
  ["image/gif", [0x47, 0x49, 0x46, 0x38]],
  ["application/pdf", [0x25, 0x50, 0x44, 0x46, 0x2d]],
  ["image/webp", [0x57, 0x45, 0x42, 0x50], 8],
]

export function sniff(bytes: Buffer) {
  for (const [type, signature, at = 0] of SIGNATURES)
    if (signature.every((b, i) => bytes[at + i] === b) && (type !== "image/webp" || bytes.subarray(0, 4).toString("latin1") === "RIFF"))
      return type
  const text = bytes.toString("utf8")
  return Buffer.from(text, "utf8").equals(bytes) && !/[\0-\x08\x0e-\x1f]/.test(text) ? "text/plain" : "application/octet-stream"
}

// Files as the runner reported them. Anything malformed refuses the whole set: no partial guesses.
export function runFiles(raw: unknown): RunFile[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > FILE_COUNT) throw new Error("Invalid files")
  const names = new Set<string>()
  let total = 0
  return raw.map(entry => {
    const { name, data } = (entry ?? {}) as Record<string, unknown>
    if (typeof name !== "string" || !NAME.test(name) || names.has(name) || typeof data !== "string" || data.length % 4
      || !BASE64.test(data)) throw new Error("Invalid files")
    names.add(name)
    const bytes = Buffer.from(data, "base64")
    total += bytes.length
    if (total > FILE_BYTES) throw new Error("Invalid files")
    return { name, type: sniff(bytes), size: bytes.length, data }
  })
}

// Long text keeps its start and its end: the first lines usually say what the code found, the last
// ones how it ended.
export function clip(text: string, limit = OUTPUT_LIMIT) {
  if (text.length <= limit) return text
  const head = Math.floor(limit / 4)
  const marker = `\n[… ${text.length - limit} characters cut …]\n`
  return text.slice(0, head) + marker + text.slice(text.length - (limit - head - marker.length))
}

export function fileSummary(files: RunFile[]) {
  if (!files.length) return ""
  const kb = Math.max(1, Math.round(files.reduce((n, f) => n + f.size, 0) / 1024))
  return ` · ${files.length} file${files.length === 1 ? "" : "s"}, ${kb} KB`
}
