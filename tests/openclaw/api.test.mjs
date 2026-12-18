import test from "node:test"
import assert from "node:assert/strict"
import { apiBase } from "../../openclaw/index.js"

test("the plugin reaches Pirlo on loopback or one tailnet address only", () => {
  assert.equal(apiBase(undefined), "http://127.0.0.1:18767")
  assert.equal(apiBase("http://100.64.0.1:18767"), "http://100.64.0.1:18767")
  assert.equal(apiBase("http://100.127.255.254:18767"), "http://100.127.255.254:18767")
  for (const bad of ["", "http://127.0.0.1:18768", "https://100.64.0.1:18767", "http://100.64.0.1:18767/",
                     "http://100.63.0.1:18767", "http://100.128.0.1:18767", "http://100.064.0.1:18767",
                     "http://100.64.0.256:18767", "http://100.64.0.1:18767@evil.test", "http://evil.test:18767",
                     "http://user@100.64.0.1:18767", "http://100.64.0.1:18767?x"])
    assert.throws(() => apiBase(bad), /PIRLO_API/, bad)
})
