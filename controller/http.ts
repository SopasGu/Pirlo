import type { IncomingHttpHeaders } from "node:http"
import { CODE_LIMIT } from "./controller.ts"
import { Failure } from "./store.ts"
import { TOKEN_LIMIT } from "./vault.ts"

// Most routes carry a few short fields.
export const BODY_LIMIT = 4096
// A key or token with its destination and fields. JSON writes each character of a token as at most 2 bytes.
export const KEY_BODY_LIMIT = BODY_LIMIT + TOKEN_LIMIT * 2
// A website login: two addresses and a list of host names.
export const LOGIN_BODY_LIMIT = 16384
// The execute route carries up to CODE_LIMIT UTF-16 code units of code. JSON.stringify
// writes each one as at most 6 bytes (a control character or lone surrogate becomes
// \uXXXX; non-ASCII text is at most 3 bytes per unit), plus {"code":""}.
export const EXECUTE_BODY_LIMIT = CODE_LIMIT * 6 + 64

export async function readJson(req: AsyncIterable<Buffer> & { headers: IncomingHttpHeaders }, limit = BODY_LIMIT) {
  if (req.headers["content-type"] !== "application/json") throw new Failure(415)
  const chunks = []
  let length = 0
  for await (const chunk of req) {
    length += chunk.length
    if (length > limit) throw new Failure(413)
    chunks.push(chunk)
  }
  try {
    // Decode once after joining, so a character split across chunks stays intact.
    return JSON.parse(Buffer.concat(chunks).toString("utf8"))
  } catch {
    throw new Failure(400)
  }
}
