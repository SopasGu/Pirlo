import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { mkdtempSync, readFileSync, realpathSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { agentIds, brief, descriptions, GUIDANCE, headerValue, paired, saveFiles, sessionAgent } from "../../openclaw/paired.js"

const TOKEN = "c".repeat(64)
const GRANT = "00000000-0000-4000-8000-0000000000aa"
const front = { agentId: "front", sessionKey: "agent:front:subagent:one" }
const cell = { resource: "service:camera", service: "Camera", operation: "front", title: "Check the front door",
  description: "Move and read", mode: "ask", seconds: 120, baseUrl: "https://camera.test", header: "X-API-Key",
  credentialVariable: "PROTECT_API_KEY", routes: [{ method: "GET", path: "/snapshot" }] }

// A fake Pirlo that records each call with its identity headers.
async function pirlo({ access = [cell], states = [], ran, refuse = [] } = {}) {
  const calls = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString("utf8")
    calls.push({ method: req.method, url: req.url, body: text && JSON.parse(text), auth: req.headers.authorization,
      agent: req.headers["x-pirlo-agent"], session: req.headers["x-pirlo-session"], call: req.headers["x-pirlo-call"] })
    res.setHeader("Content-Type", "application/json")
    res.setHeader("Connection", "close")
    if (req.url === "/v1/pair") return res.end(JSON.stringify({ gateway: "g", token: TOKEN }))
    if (req.url === "/v1/agents") return res.end("[]")
    if (req.url === "/v1/access") return res.end(JSON.stringify(access))
    if (req.url === "/v1/sessions/end") return res.end('{"ended":true}')
    if (ran && req.url.endsWith("/execute")) {
      const next = ran.shift()
      if (next.status) { res.statusCode = next.status; return res.end("{}") }
      return res.end(JSON.stringify(next))
    }
    if (req.method === "POST" && req.url === "/v1/grants" && refuse.length) {
      const next = refuse.shift()
      res.statusCode = next.status
      return res.end(JSON.stringify({ error: next.status, ...(next.reason ? { reason: next.reason } : {}) }))
    }
    const state = req.method === "POST" && req.url === "/v1/grants" ? "requested" : states.shift() ?? "active"
    // A state may come with the reason Pirlo closed the grant.
    res.end(JSON.stringify({ id: GRANT, ...(typeof state === "string" ? { state } : state), deadline: 5, requestedSeconds: 120 }))
  })
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  server.keepAliveTimeout = 0
  const base = "http://127.0.0.1:" + server.address().port
  return { base, calls, close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections() }) }
}

function host(fake, config = { mode: "paired", pairingCode: "ABCD-EFGH-JKLM" }) {
  const tools = {}, hooks = {}, services = [], injected = [], warnings = [], guidance = []
  const api = {
    pluginConfig: config, logger: { warn: t => warnings.push(t), info() {} },
    on: (name, fn) => { hooks[name] = fn },
    registerService: s => services.push(s),
    registerTool: (factory, { name, promptGuidance }) => { tools[name] = factory; if (promptGuidance) guidance.push(promptGuidance) },
  }
  const plugin = paired(api, { base: fake.base, ownerOrigin: "https://owner.test", config,
    execute: async (_bin, args) => { injected.push(JSON.parse(args[4])) } })
  const stateDir = mkdtempSync(join(tmpdir(), "pirlo-paired-"))
  const start = (agents = { entries: { main: {}, front: {}, patrol: {} } }) =>
    services[0].start({ config: { agents }, stateDir, logger: api.logger })
  return { tools, hooks, services, injected, warnings, guidance, plugin, stateDir, start,
    tool: (name, ctx = front) => tools[name](ctx) }
}

test("agent ids come from either config shape", async () => {
  assert.deepEqual(await agentIds({ agents: { entries: { a: {}, b: {} } } }), ["a", "b"])
  assert.deepEqual(await agentIds({ agents: { list: [{ id: "x" }, { id: "y" }, { id: "x" }] } }), ["x", "y"])
  assert.deepEqual(await agentIds({}), ["main"])
  assert.equal(sessionAgent("agent:front:subagent:1"), "front")
  assert.equal(sessionAgent("global"), undefined)
})

test("the service pairs once with the code, keeps the token private, and reports the agents", async () => {
  const fake = await pirlo()
  try {
    const h = host(fake)
    assert.deepEqual(h.services[0].reload, { configPrefixes: ["agents"] })
    await h.start()
    const state = join(h.stateDir, "pirlo-gateway.json")
    assert.equal(statSync(state).mode & 0o777, 0o600)
    assert.equal(JSON.parse(readFileSync(state, "utf8")).token, TOKEN)
    assert.deepEqual(fake.calls[0], { method: "POST", url: "/v1/pair", body: { code: "ABCD-EFGH-JKLM", name: "openclaw" },
      auth: undefined, agent: undefined, session: undefined, call: undefined })
    assert.deepEqual(fake.calls[1].body, { agents: ["main", "front", "patrol"] })
    assert.equal(fake.calls[1].auth, "Bearer " + TOKEN)
    // A restart, or a change to the agents, reuses the stored token and syncs again.
    await h.start({ entries: { main: {} } })
    assert.deepEqual(fake.calls.map(c => c.url), ["/v1/pair", "/v1/agents", "/v1/agents"])
    assert.deepEqual(fake.calls[2].body, { agents: ["main"] })
  } finally { await fake.close() }
})

test("without a code the plugin waits for pairing and tools refuse", async () => {
  const fake = await pirlo()
  try {
    const h = host(fake, { mode: "paired" })
    await h.start()
    assert.equal(fake.calls.length, 0)
    assert.match(h.warnings[0], /not paired/)
    await assert.rejects(h.tool("pirlo_list_access").execute("call-1", {}), /not paired/)
  } finally { await fake.close() }
})

test("identity comes from the runtime: agent, session and call id, never tool input", async () => {
  const fake = await pirlo({ states: ["requested", "active"] })
  try {
    const h = host(fake)
    await h.start()
    h.hooks.subagent_spawned({ childSessionKey: front.sessionKey }, { requesterSessionKey: "agent:main:telegram:dm:7" })
    const listed = await h.tool("pirlo_list_access").execute("call-0", {})
    assert.equal(listed.details.access[0].credentialVariable, "PROTECT_API_KEY")
    for (const bad of [{ purpose: "x", agent: "patrol" }, { purpose: "" }, {}, { purpose: "x", seconds: 1.5 }])
      await assert.rejects(h.tool("pirlo_request_access").execute("call-1", bad), /Invalid Pirlo arguments/)
    const result = await h.tool("pirlo_request_access").execute("call-1", { purpose: "Check the door", seconds: 600 })
    assert.equal(result.details.state, "active")
    const request = fake.calls.find(c => c.method === "POST" && c.url === "/v1/grants")
    assert.deepEqual(request.body, { resource: "service:camera", operation: "front", purpose: "Check the door", seconds: 120 })
    assert.equal(request.agent, "front")
    // Session and call are keyed digests, not the raw values.
    assert.match(request.session, /^[a-f0-9]{64}$/)
    assert.match(request.call, /^[a-f0-9]{64}$/)
    assert.ok(!JSON.stringify(fake.calls).includes(front.sessionKey))
    // Another call in the same session is another request; the same call again is the same one.
    await h.tool("pirlo_request_access").execute("call-2", { purpose: "Again" })
    await h.tool("pirlo_request_access").execute("call-2", { purpose: "Again" })
    const posts = fake.calls.filter(c => c.method === "POST" && c.url === "/v1/grants")
    assert.equal(new Set(posts.map(c => c.session)).size, 1)
    assert.deepEqual(posts.map(c => c.call === posts[0].call), [true, false, false])
    assert.equal(posts[1].call, posts[2].call)
    // The review link went to the parent that delegated the work, once per grant.
    assert.deepEqual(h.injected.map(m => m.sessionKey), ["agent:main:telegram:dm:7"])
    assert.match(h.injected[0].message, /^front asks for "Check the front door" for 2 min\. \[Review #0000aa in Pirlo\]\(https:\/\/owner\.test\/console\/#grant\//)
  } finally { await fake.close() }
})

test("an agent running on its own gets the link in its own session; ambiguous requests ask for a choice", async () => {
  const fake = await pirlo({ access: [cell, { ...cell, operation: "status", title: "Read status" }], states: ["denied"] })
  try {
    const h = host(fake)
    await h.start()
    const own = { agentId: "patrol", sessionKey: "agent:patrol:main" }
    const unclear = await h.tool("pirlo_request_access", own).execute("call-1", { purpose: "Look" })
    assert.match(unclear.details.error, /Several operations fit/)
    const none = await h.tool("pirlo_request_access", own).execute("call-2", { purpose: "Look", operation: "delete" })
    assert.match(none.details.error, /Nothing you may request/)
    const denied = await h.tool("pirlo_request_access", own).execute("call-3", { purpose: "Look", operation: "status" })
    assert.equal(denied.details.state, "denied")
    assert.deepEqual(h.injected.map(m => m.sessionKey), ["agent:patrol:main"])
  } finally { await fake.close() }
})

test("terminal session events release that session only; turn boundaries and restarts do not", async () => {
  const fake = await pirlo()
  try {
    const h = host(fake)
    await h.start()
    await h.hooks.subagent_ended({ targetSessionKey: "agent:front:subagent:one", reason: "done" })
    await h.hooks.session_end({ sessionId: "s", sessionKey: "agent:patrol:main", reason: "reset", messageCount: 3 },
      { agentId: "patrol", sessionId: "s" })
    for (const reason of ["compaction", "shutdown", "restart", undefined])
      await h.hooks.session_end({ sessionId: "s", sessionKey: "agent:patrol:main", reason, messageCount: 3 }, { agentId: "patrol" })
    assert.equal(h.hooks.agent_end, undefined)
    const ends = fake.calls.filter(c => c.url === "/v1/sessions/end")
    assert.deepEqual(ends.map(c => c.agent), ["front", "patrol"])
    assert.notEqual(ends[0].session, ends[1].session)
  } finally { await fake.close() }
})

test("paired MCP tools expose constrained arguments and never send code alongside them", async () => {
  const mcp = { tool: "move_camera", arguments: { preset: [1] } }
  const fake = await pirlo({ access: [{ ...cell, mcp }] })
  try {
    const h = host(fake)
    await h.start()
    const list = await h.tool("pirlo_list_access").execute("list", {})
    assert.deepEqual(list.details.access[0].mcp, mcp)
    const input = { grantId: GRANT, arguments: { preset: 1 } }
    await h.tool("pirlo_execute").execute("invoke", input)
    assert.deepEqual(fake.calls.at(-1).body, { arguments: input.arguments })
    await assert.rejects(h.tool("pirlo_execute").execute("bad", { ...input, code: "print(1)" }))
  } finally { await fake.close() }
})

test("each turn the agent is told what Pirlo offers it, or that nothing is allowed yet", async () => {
  const fake = await pirlo({ access: [{ ...cell, about: "Cameras at the owner's home.",
    inputs: [{ name: "camera", title: "Camera", required: true }] }, { ...cell, operation: "status", title: "Read status", mode: "first" }] })
  try {
    const h = host(fake)
    assert.equal(await h.hooks.before_prompt_build({}, front), undefined, "nothing before pairing")
    // Standing guidance, on one tool, needs no conversation access and names no service.
    assert.equal(h.guidance.length, 1)
    assert.match(h.guidance[0], /only way you can reach those services[\s\S]*Do not look for keys/)
    assert.match(h.guidance[0], /check Pirlo first, before local files/)
    assert.match(h.guidance[0], /pirlo_run with { resource, operation, purpose, code }/)
    await h.start()
    const allowed = { ...front, toolAuthority: { allows: name => name === "pirlo_list_access", assertActive() {} } }
    const { appendSystemContext: text } = await h.hooks.before_prompt_build({}, allowed)
    assert.match(text, /only way you can reach them: do not look for keys, log in, or call these services directly/)
    // One line per service, from its file: what it is, then each operation and how it starts.
    assert.match(text, /^- Camera: Cameras at the owner's home\. Check the front door \(owner approves; you name the camera\); Read status \(first request, owner decides\)$/m)
    assert.match(text, /pirlo_run/)
    const access = fake.calls.filter(c => c.url === "/v1/access")
    assert.equal(access.length, 1)
    assert.equal(access[0].agent, "front")
    // Kept for 30 seconds, and skipped on a turn that may not call Pirlo's tools.
    await h.hooks.before_prompt_build({}, allowed)
    assert.equal(fake.calls.filter(c => c.url === "/v1/access").length, 1)
    assert.equal(await h.hooks.before_prompt_build({}, { ...front, toolAuthority: { allows: () => false } }), undefined)
  } finally { await fake.close() }
  const empty = await pirlo({ access: [] })
  try {
    const h = host(empty)
    await h.start()
    const { appendSystemContext: text } = await h.hooks.before_prompt_build({}, front)
    assert.match(text, /not allowed you anything/)
    assert.match(text, /Pirlo console under Agents/)
    assert.match(text, /nothing to troubleshoot/)
  } finally { await empty.close() }
  // Past a size that stays cheap every turn, only the services are named.
  const many = brief(Array.from({ length: 13 }, (_, i) => ({ ...cell, resource: "r" + i, service: "Service " + i, about: "About " + i })))
  assert.match(many, /^- Service 12: About 12$/m)
  assert.doesNotMatch(many, /Check the front door/)
})

test("pirlo_run requests, runs once and always closes; refusals say what to tell the user", async () => {
  const fake = await pirlo({ states: ["active"] })
  try {
    const h = host(fake)
    await h.start()
    const ran = await h.tool("pirlo_run").execute("run-1", { purpose: "Check the door", code: "print(1)" })
    assert.equal(ran.details.state, "done")
    const urls = fake.calls.map(c => c.url)
    assert.ok(urls.some(u => u.endsWith("/execute")))
    assert.ok(urls.at(-1).endsWith("/release"), "the grant is closed after the run")
    // Code and MCP arguments are one or the other.
    await assert.rejects(h.tool("pirlo_run").execute("run-2", { purpose: "x" }), /Invalid Pirlo arguments/)
  } finally { await fake.close() }
  const denied = await pirlo({ states: ["denied"] })
  try {
    const h = host(denied)
    await h.start()
    const out = await h.tool("pirlo_run").execute("run-3", { purpose: "Check the door", code: "print(1)" })
    assert.equal(out.details.state, "denied")
    assert.match(out.details.next, /owner denied/)
    assert.ok(!denied.calls.some(c => c.url.endsWith("/execute")), "nothing runs without a grant")
  } finally { await denied.close() }
})

test("a grant says which routes stay closed because the request named no value for them", async () => {
  const view = { ...cell, operation: "view", title: "View cameras", routes: [{ method: "GET", path: "/cameras" },
    { method: "GET", path: "/cameras/{camera}/snapshot" }], inputs: [{ name: "camera", title: "Camera", required: false }] }
  const fake = await pirlo({ access: [view], states: ["active", "active"] })
  try {
    const h = host(fake)
    await h.start()
    const bare = await h.tool("pirlo_request_access").execute("call-1", { purpose: "Snapshot" })
    assert.deepEqual(bare.details.notOpened, ["GET /cameras/{camera}/snapshot"])
    assert.match(bare.details.next, /named no camera.*request again with values/)
    const named = await h.tool("pirlo_request_access").execute("call-2", { purpose: "Snapshot", values: { camera: "a".repeat(24) } })
    assert.equal(named.details.state, "active")
    assert.equal(named.details.notOpened, undefined)
  } finally { await fake.close() }
})

test("a request may name a list of values or any value; other shapes are refused before reaching Pirlo", async () => {
  const move = { ...cell, operation: "move", title: "Move a camera", routes: [{ method: "POST", path: "/goto/{slot}" }],
    inputs: [{ name: "slot", title: "Slot", required: true }] }
  const fake = await pirlo({ access: [move], states: ["active", "active"] })
  try {
    const h = host(fake)
    await h.start()
    for (const slot of [["1", "3", "6"], "*"]) {
      const out = await h.tool("pirlo_request_access").execute("call-" + slot, { purpose: "Find the porch view", values: { slot } })
      assert.equal(out.details.state, "active")
    }
    const sent = fake.calls.filter(c => c.method === "POST" && c.url.endsWith("/grants")).map(c => c.body.values)
    assert.deepEqual(sent, [{ slot: ["1", "3", "6"] }, { slot: "*" }])
    for (const slot of [7, [1, 2], { a: "1" }, Array.from({ length: 21 }, (_, i) => String(i))])
      await assert.rejects(h.tool("pirlo_request_access").execute("bad", { purpose: "x", values: { slot } }), /Invalid Pirlo arguments/)
    // A one-value list reaches Pirlo as sent: Pirlo treats it as that value.
    await h.tool("pirlo_request_access").execute("call-one", { purpose: "Find the porch view", values: { slot: ["1"] } })
    assert.deepEqual(fake.calls.at(-2).body.values, { slot: ["1"] })
    // The schema the model sees allows exactly these shapes, and the guidance says when to use them.
    assert.deepEqual(h.tool("pirlo_run").parameters.properties.values.additionalProperties.anyOf.map(t => t.type), ["string", "array"])
  } finally { await fake.close() }
})

test("Pirlo's reason for refusing a request reaches the agent as the error", async () => {
  const fake = await pirlo({ refuse: [
    { status: 400, reason: "slot does not fit: slot takes digits text of 1 to 3 characters, a list of up to 20, or \"*\" for any value." },
    { status: 422, reason: "A value in camera is not on the device's list: use an option id from pirlo_list_access." },
    { status: 400 },
  ] })
  try {
    const h = host(fake)
    await h.start()
    const ask = id => h.tool("pirlo_request_access").execute(id, { purpose: "Look", values: { slot: "x" } })
    const bad = await ask("r1")
    assert.match(bad.details.error, /^slot does not fit: slot takes digits/)
    assert.match(bad.details.next, /one value, a list of up to 20, or "\*"/)
    assert.match((await ask("r2")).details.error, /^A value in camera is not on the device's list/)
    // An older Pirlo that gives no reason still gets the general message.
    assert.equal((await ask("r3")).details.error, "Pirlo refused the request's inputs.")
  } finally { await fake.close() }
})

test("a run's files are saved in the agent's workspace, and cut-off text and a busy grant say what to do", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 7, 7])
  const fake = await pirlo({ ran: [
    { exit: 0, output: "start [cut] end", truncated: true, files: [{ name: "snap.png", type: "image/png", size: 10, data: png.toString("base64") }] },
    { status: 423 },
  ] })
  const workspace = mkdtempSync(join(tmpdir(), "pirlo-ws-"))
  try {
    const h = host(fake)
    await h.start()
    const ctx = { ...front, workspaceDir: workspace }
    const result = await h.tool("pirlo_execute", ctx).execute("call-1", { grantId: GRANT, code: "print(1)" })
    const [file] = result.details.files
    assert.ok(file.path.startsWith(realpathSync(workspace) + "/pirlo-files/"))
    assert.deepEqual(readFileSync(file.path), png)
    assert.equal(file.type, "image/png")
    assert.equal(statSync(file.path).mode & 0o777, 0o600)
    assert.match(result.details.filesNext, /MEDIA:<path>/)
    assert.match(result.details.outputNext, /save longer data as a file in PIRLO_OUT/)
    // The file's bytes never reach the model's context.
    assert.ok(!result.content[0].text.includes(png.toString("base64")))
    const busy = await h.tool("pirlo_execute", ctx).execute("call-2", { grantId: GRANT, code: "print(2)" })
    assert.match(busy.details.next, /one run at a time/)
  } finally { await fake.close() }
  // Without a workspace the files are listed, not written anywhere.
  const listed = saveFiles([{ name: "a.txt", type: "text/plain", size: 1, data: "YQ==" }], undefined, GRANT)
  assert.deepEqual(listed.files, [{ name: "a.txt", type: "text/plain", size: 1 }])
  assert.throws(() => saveFiles([{ name: "../x", type: "text/plain", size: 1, data: "YQ==" }], workspace, GRANT), /Invalid file name/)
})

test("a website login: the agent learns it writes JavaScript in a signed-in browser, and why a sign-in failed", async () => {
  const site = { resource: "00000000-0000-4000-8000-0000000000bb", service: "Example Shop", operation: "view", title: "View pages",
    description: "Open pages", about: "The owner's account on shop.example.test, used through a signed-in browser.", mode: "ask", seconds: 600,
    baseUrl: "https://shop.example.test/orders", header: null, credentialVariable: null,
    browser: { start: "https://shop.example.test/orders", hosts: ["shop.example.test"] }, routes: [{ method: "GET", path: "/**" }] }
  const fake = await pirlo({ access: [site], states: ["active", "closed",
    { state: "closing", reason: "signin_password_rejected" }, { state: "closed", reason: "signin_elsewhere" }],
  ran: [{ exit: 0, output: "Order 1042", truncated: false }] })
  try {
    const h = host(fake)
    await h.start()
    const [listed] = (await h.tool("pirlo_list_access").execute("list", {})).details.access
    assert.deepEqual([listed.browser.start, listed.browser.hosts, "header" in listed, "credentialVariable" in listed],
      [site.browser.start, site.browser.hosts, false, false])
    assert.match(listed.browser.code, /JavaScript[\s\S]*signed in/)
    const run = id => h.tool("pirlo_run").execute(id, { purpose: "Find my last order", code: "return await page.title()" })
    assert.equal((await run("one")).details.output, "Order 1042")
    // Signing in takes part of the grant, so the usual request is longer than for an API.
    assert.equal(fake.calls.find(c => c.url === "/v1/grants").body.seconds, 300)
    const refused = (await run("two")).details
    assert.deepEqual([refused.state, refused.reason, "output" in refused], ["closing", "signin_password_rejected", false])
    assert.match(refused.next, /update the password in Pirlo[\s\S]*do not ask them to send you the password/)
    const other = (await run("three")).details
    assert.match(other.next, /could not sign in[\s\S]*tap Check/)
    assert.equal(fake.calls.filter(c => c.url.endsWith("/execute")).length, 1, "nothing runs after a failed sign-in")
    assert.match(h.guidance[0], /Never ask the user for the password/)
    assert.match(brief([site]), /Example Shop: The owner's account on shop\.example\.test/)
  } finally { await fake.close() }
})

test("agents get the header's value as code to copy, with Bearer only where the service needs it", async () => {
  const bearer = { ...cell, resource: "notes", header: "Authorization", credentialVariable: "PIRLO_BEARER_TOKEN", scheme: "bearer" }
  const mcp = { ...bearer, resource: "tools", mcp: { tool: "search", arguments: {} } }
  const fake = await pirlo({ access: [cell, bearer, mcp] })
  try {
    const h = host(fake)
    await h.start()
    const [plain, token, tool] = (await h.tool("pirlo_list_access").execute("call", {})).details.access
    assert.deepEqual([plain.header, plain.headerValue], ["X-API-Key", 'os.environ["PROTECT_API_KEY"]'])
    assert.deepEqual([token.header, token.headerValue], ["Authorization", '"Bearer " + os.environ["PIRLO_BEARER_TOKEN"]'])
    // Pirlo's own client calls MCP tools, so there is no header for the agent to write.
    assert.ok(!("headerValue" in tool))
    // It is the Python it claims to be.
    const run = value => execFileSync("python3", ["-c", "import os; print(" + value + ")"], { encoding: "utf8",
      env: { PATH: process.env.PATH, PROTECT_API_KEY: "ref", PIRLO_BEARER_TOKEN: "ref" } }).trim()
    assert.deepEqual([run(plain.headerValue), run(token.headerValue)], ["ref", "Bearer ref"])
    assert.equal(headerValue(undefined, "X"), 'os.environ["X"]')
  } finally { await fake.close() }
})

test("every place that teaches an agent to send a key names headerValue", () => {
  const skill = readFileSync(new URL("../../openclaw/skills/pirlo/SKILL.md", import.meta.url), "utf8")
  assert.match(skill, /HEADERS = \{"<header>": <headerValue>\}/)
  for (const text of [skill, GUIDANCE, descriptions.pirlo_execute]) {
    assert.match(text, /headerValue/)
    assert.match(text, /Bearer/)
    assert.doesNotMatch(text, /os\.environ\["<credentialVariable>"\]/)
  }
})
