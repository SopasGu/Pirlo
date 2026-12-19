import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { clip, FILE_BYTES, runFiles, sniff } from "./files.ts"

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const b64 = (b: Buffer | string) => Buffer.from(b).toString("base64")

test("a file's type comes from its bytes, never its name", () => {
  assert.equal(sniff(png), "image/png")
  assert.equal(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg")
  assert.equal(sniff(Buffer.from("%PDF-1.7")), "application/pdf")
  assert.equal(sniff(Buffer.from("RIFF\0\0\0\0WEBPVP8 ")), "image/webp")
  assert.equal(sniff(Buffer.from("name,state\ncam,up\n")), "text/plain")
  assert.equal(sniff(Buffer.from([0, 1, 2, 0xfe])), "application/octet-stream")
  assert.deepEqual(runFiles([{ name: "photo.txt", data: b64(png) }]).map(f => f.type), ["image/png"])
})

test("files are refused as a set when any is malformed or the set is too large", () => {
  assert.deepEqual(runFiles(undefined), [])
  for (const bad of [
    "x", [{ name: "../up", data: b64("a") }], [{ name: ".hidden", data: b64("a") }], [{ name: "a", data: "@@@@" }],
    [{ name: "a", data: b64("a") }, { name: "a", data: b64("b") }], [{ name: "a" }],
    Array.from({ length: 6 }, (_, i) => ({ name: "f" + i, data: b64("a") })),
    [{ name: "big", data: b64(Buffer.alloc(FILE_BYTES + 1)) }],
  ]) assert.throws(() => runFiles(bad), /Invalid files/, JSON.stringify(bad).slice(0, 60))
  assert.equal(runFiles([{ name: "ok.bin", data: b64(Buffer.alloc(FILE_BYTES)) }])[0].size, FILE_BYTES)
})

test("long text keeps its start and its end", () => {
  const text = "START" + "x".repeat(10_000) + "END"
  const cut = clip(text)
  assert.equal(cut.length, 4000)
  assert.ok(cut.startsWith("START") && cut.endsWith("END"))
  assert.match(cut, /\[… 6008 characters cut …\]/)
  assert.equal(clip("short"), "short")
})

test("the sandbox runner returns saved files, skips links and extras, and keeps start and end", () => {
  const code = [
    "import os", "o = os.environ['PIRLO_OUT']", "print('first line'); print('y' * 6000); print('last line')",
    "open(os.path.join(o, 'snap.png'), 'wb').write(bytes([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]))",
    "os.symlink('/etc/hostname', os.path.join(o, 'link'))",
    "[open(os.path.join(o, 'z%d.txt' % i), 'w').write('z') for i in range(6)]",
  ].join("\n")
  const out = execFileSync("python3", ["-I", new URL("./runner.py", import.meta.url).pathname, code, "PIRLO_NONE"], { encoding: "utf8" })
  const result = JSON.parse(out.split("\n").find(l => l.startsWith("PIRLO-RESULT "))!.slice(13))
  assert.equal(result.exit, 0)
  assert.equal(result.truncated, true)
  assert.ok(result.output.startsWith("first line") && result.output.trimEnd().endsWith("z5.txt]"))
  const files = runFiles(result.files)
  assert.deepEqual(files.map(f => f.name), ["snap.png", "z0.txt", "z1.txt", "z2.txt", "z3.txt"])
  assert.equal(files[0].type, "image/png")
})
