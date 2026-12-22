import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../../openclaw/index.js"

const token = "a".repeat(64)
const id = "00000000-0000-4000-8000-000000000007"
const worker = { agentId: "front", sessionKey: "agent:front:subagent:example" }

// A fake Pirlo on the plugin's fixed loopback address records each call.
async function pirlo(states, executed = { exit: 0, output: "move 204\n", truncated: false }) {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString("utf8")
    calls.push({ method: req.method, url: req.url, body: body && JSON.parse(body), auth: req.headers.authorization })
    res.setHeader("Content-Type", "application/json")
    res.setHeader("Connection", "close")
    if (req.url === "/v1/operations") return res.end(JSON.stringify({
      service: { url: "https://camera.test", header: "X-API-Key", reference: "PROTECT_API_KEY" },
      operations: { front: { description: "Move and read", routes: [{ method: "GET", path: "/snapshot" }] } },
    }))
    if (req.url.endsWith("/execute")) return res.end(JSON.stringify(executed))
    const state = req.method === "POST" ? "requested" : states.shift() ?? "active"
    res.end(JSON.stringify({ id, state, deadline: 5 }))
  })
  await new Promise(resolve => server.listen(18767, "127.0.0.1", resolve))
  server.keepAliveTimeout = 0
  return { calls, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}

function tools(ctx = worker) {
  const home = mkdtempSync(join(tmpdir(), "pirlo-plugin-"))
  writeFileSync(join(home, ".pirlo-front"), token)
  process.env.HOME = home
  const found = {}
  plugin.register({
    on: () => {}, logger: { warn() {} },
    registerTool: (factory, { name }) => { found[name] = factory(ctx) },
  })
  return found
}

test("one request call waits for the owner's decision and activation", async () => {
  const fake = await pirlo(["requested", "requested", "approved", "provisioning", "active"])
  try {
    const result = await tools().pirlo_request_access.execute("call", {})
    assert.equal(result.details.state, "active")
    assert.equal(fake.calls.filter(c => c.method === "GET").length, 5)
    assert.equal(fake.calls[0].body.operation, "front")
    assert.ok(fake.calls.every(c => c.auth === "Bearer " + token))
  } finally { await fake.close() }
})

test("a denial or timeout ends the wait with that outcome", async () => {
  for (const outcome of ["denied", "timed_out"]) {
    const fake = await pirlo(["requested", outcome])
    try {
      assert.equal((await tools().pirlo_request_access.execute("call", {})).details.state, outcome)
    } finally { await fake.close() }
  }
})

test("execute forwards only the worker's code and returns Pirlo's bounded result", async () => {
  const fake = await pirlo([])
  try {
    const list = await tools().pirlo_list_access.execute("call", {})
    assert.deepEqual(list.details, { operation: "front", description: "Move and read",
      routes: [{ method: "GET", path: "/snapshot" }], baseUrl: "https://camera.test",
      header: "X-API-Key", credentialVariable: "PROTECT_API_KEY", headerValue: 'os.environ["PROTECT_API_KEY"]' })
    const code = "print('hello')"
    const result = await tools().pirlo_execute.execute("call", { grantId: id, code })
    assert.deepEqual(result.details, { exit: 0, output: "move 204\n", truncated: false })
    const sent = fake.calls.find(c => c.url.endsWith("/execute"))
    assert.deepEqual(sent.body, { code })
    assert.equal(sent.url, "/v1/grants/" + id + "/execute")
    // The plugin and controller share one limit in UTF-16 code units; escapes and UTF-8 survive.
    const largest = "\"\\\n€😀".repeat(Math.floor(8192 / 6)) + "xx"
    assert.equal(largest.length, 8192)
    await tools().pirlo_execute.execute("call", { grantId: id, code: largest })
    assert.deepEqual(fake.calls.at(-1).body, { code: largest })
    await assert.rejects(tools().pirlo_execute.execute("call", { grantId: id, code: largest + "😀" }),
      /Invalid grant arguments/)
  } finally { await fake.close() }
})

test("arguments are exact and only delegated workers may call", async () => {
  const fake = await pirlo([])
  try {
    const t = tools()
    for (const input of [{}, { grantId: id }, { code: "x" }, { grantId: id, code: "x", sandbox: "other" },
      { grantId: "../../console", code: "x" }, { grantId: id, code: "x".repeat(8193) }, { grantId: id, code: 7 }])
      await assert.rejects(t.pirlo_execute.execute("call", input), /Invalid grant arguments/)
    await assert.rejects(t.pirlo_request_access.execute("call", { operation: "status" }), /Invalid grant arguments/)
    for (const ctx of [{ agentId: "main", sessionKey: "agent:main:main" },
      { agentId: "front", sessionKey: "agent:status:subagent:x" }])
      await assert.rejects(tools(ctx).pirlo_request_access.execute("call", {}), /Only delegated camera workers/)
    assert.equal(fake.calls.length, 0)
  } finally { await fake.close() }
})
