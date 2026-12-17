import assert from "node:assert/strict"
import { test } from "node:test"
import { CODE_LIMIT } from "./controller.ts"
import { BODY_LIMIT, EXECUTE_BODY_LIMIT, readJson } from "./http.ts"
import { Failure } from "./store.ts"

// A request body delivered in the given chunks.
function request(chunks: Buffer[], type = "application/json") {
  return { headers: { "content-type": type }, async *[Symbol.asyncIterator]() { yield* chunks } }
}
const encode = (value: unknown) => Buffer.from(JSON.stringify(value), "utf8")
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

test("the largest code the controller accepts always fits the execute body limit", async () => {
  // Each string is exactly CODE_LIMIT UTF-16 code units, the controller's own measure.
  const worst = {
    quotes: '"'.repeat(CODE_LIMIT), backslashes: "\\".repeat(CODE_LIMIT), controls: "\u0001".repeat(CODE_LIMIT),
    newlines: "\n".repeat(CODE_LIMIT), latin: "é".repeat(CODE_LIMIT), euro: "€".repeat(CODE_LIMIT),
    emoji: "😀".repeat(CODE_LIMIT / 2), surrogates: "\ud800".repeat(CODE_LIMIT),
  }
  for (const [name, code] of Object.entries(worst)) {
    assert.equal(code.length, CODE_LIMIT, name)
    const body = encode({ code })
    assert.ok(body.length <= EXECUTE_BODY_LIMIT, name)
    const parsed = await readJson(request([body]), EXECUTE_BODY_LIMIT)
    assert.equal(parsed.code, code, name)
  }
  // The worst case uses almost all of it, so the bound stays tight.
  assert.ok(encode({ code: worst.controls }).length > EXECUTE_BODY_LIMIT - 64)
})

test("bodies are bounded in bytes at exactly the limit", async () => {
  for (const limit of [BODY_LIMIT, EXECUTE_BODY_LIMIT]) {
    const pad = (n: number) => Buffer.from('{"code":"x"}' + " ".repeat(n - 12))
    assert.deepEqual(await readJson(request([pad(limit)]), limit), { code: "x" })
    await assert.rejects(readJson(request([pad(limit + 1)]), limit), rejected(413))
  }
  // Other routes keep the small default: an execute-sized body is refused there.
  await assert.rejects(readJson(request([encode({ code: "€".repeat(2000) })])), rejected(413))
})

test("UTF-8 split across chunks decodes intact; bad JSON and content types are refused", async () => {
  const body = encode({ code: "print('€😀')" })
  const cut = body.indexOf(Buffer.from("€")) + 1
  assert.deepEqual(await readJson(request([body.subarray(0, cut), body.subarray(cut)])), { code: "print('€😀')" })
  // Invalid UTF-8 becomes U+FFFD instead of passing raw bytes on.
  const invalid = Buffer.concat([Buffer.from('{"code":"'), Buffer.from([0xff]), Buffer.from('"}')])
  assert.deepEqual(await readJson(request([invalid])), { code: "�" })
  await assert.rejects(readJson(request([Buffer.from('{"code":')])), rejected(400))
  await assert.rejects(readJson(request([body], "text/plain")), rejected(415))
})
