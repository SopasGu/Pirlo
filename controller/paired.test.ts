import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

// The real server in paired mode, over HTTP. OpenShell is a stub that reports no sandboxes,
// so nothing here reaches a real gateway; no request below needs a sandbox.
const work = mkdtempSync(join(tmpdir(), "pirlo-paired-"))
after(() => rmSync(work, { recursive: true, force: true }))
writeFileSync(join(work, "openshell"), `#!/bin/sh
[ "$1 $2" = "sandbox list" ] && { echo '{"sandboxes":[]}'; exit 0; }
exit 1
`)
chmodSync(join(work, "openshell"), 0o755)
const OWNER = randomBytes(32).toString("hex")
const CLIENT = randomBytes(32).toString("hex")
const server = new URL("./server.ts", import.meta.url).pathname
const env = (extra: Record<string, string> = {}) => ({ PATH: work + ":" + process.env.PATH, HOME: work,
  PIRLO_DB: join(work, "pirlo.db"), PIRLO_OWNER_TOKEN: OWNER, PIRLO_CLIENT_TOKEN: CLIENT, PIRLO_PAIRED: "1", PIRLO_PORT: "18797", ...extra })
const BASE = "http://127.0.0.1:18797"

async function call(path: string, { token, body, headers = {} }:
    { token?: string, body?: unknown, headers?: Record<string, string> } = {}) {
  const res = await fetch(BASE + path, { method: body === undefined ? "GET" : "POST",
    headers: { ...(token ? { authorization: "Bearer " + token } : {}), "content-type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

test("paired mode refuses legacy worker tokens at startup", async () => {
  const child = spawn(process.execPath, [server], { env: env({ PIRLO_FRONT_TOKEN: randomBytes(32).toString("hex") }),
    stdio: "ignore" })
  const code = await new Promise(resolve => child.on("exit", resolve))
  assert.notEqual(code, 0)
})

test("a gateway pairs with a code, reports its agents and asks only within the owner's rules", async () => {
  const child = spawn(process.execPath, [server], { env: env(), stdio: ["ignore", "ignore", "inherit"] })
  after(() => child.kill())
  for (let i = 0; ; i++) {
    try {
      if ((await call("/v1/console", { token: OWNER })).status === 200) break
    } catch {}
    assert.ok(i < 100, "server did not start")
    await new Promise(resolve => setTimeout(resolve, 100))
  }

  // The console learns which build it should be running, so a page open across an update reloads.
  assert.match((await call("/v1/console", { token: OWNER })).data.build, /^[0-9a-f]{12}$/)
  // These checks are about rules; first-time asks have their own test. Only the owner can switch them.
  assert.equal((await call("/v1/settings/first-ask", { token: CLIENT, body: { on: false } })).status, 403)
  assert.deepEqual((await call("/v1/settings/first-ask", { token: OWNER, body: { on: false } })).data, { on: false })
  assert.equal((await call("/v1/pair", { body: { code: "AAAA-AAAA-AAAA", name: "home" } })).status, 403)
  assert.equal((await call("/v1/pairings", { token: CLIENT, body: {} })).status, 403)
  const { data: pairing } = await call("/v1/pairings", { token: OWNER, body: {} })
  const { status, data: { token } } = await call("/v1/pair", { body: { code: pairing.code, name: "home" } })
  assert.equal(status, 200)
  assert.equal((await call("/v1/pair", { body: { code: pairing.code, name: "again" } })).status, 403)

  const as = (agent: string, session = "a".repeat(64), call = "call-1") =>
    ({ "x-pirlo-agent": agent, "x-pirlo-session": session, "x-pirlo-call": call })
  const synced = await call("/v1/agents", { token, body: { agents: ["front", "patrol"] } })
  assert.deepEqual(synced.data.map((a: { name: string }) => a.name), ["front", "patrol"])
  assert.deepEqual((await call("/v1/access", { token, headers: as("front") })).data, [])
  assert.equal((await call("/v1/access", { token, headers: as("stranger") })).status, 403)
  const ask = { operation: "front", resource: "service:camera", purpose: "Check the door", seconds: 60 }
  assert.equal((await call("/v1/grants", { token, body: ask, headers: as("front") })).status, 403)

  const view = (await call("/v1/agents", { token: OWNER })).data
  const front = view.agents.find((a: { name: string }) => a.name === "front").id
  assert.deepEqual(view.resources.map((r: { resource: string }) => r.resource), ["service:camera"])
  // A gateway cannot set its own rules.
  const cell = { agent: front, resource: "service:camera", operation: "front", mode: "ask", seconds: 120, revision: "" }
  assert.equal((await call("/v1/rules", { token, body: cell, headers: as("front") })).status, 404)
  assert.equal((await call("/v1/agents", { token, headers: as("front") })).status, 404)
  assert.equal((await call("/v1/rules", { token: OWNER, body: cell })).status, 200)
  const access = (await call("/v1/access", { token, headers: as("front") })).data
  assert.deepEqual(access.map((a: { operation: string, mode: string }) => [a.operation, a.mode]), [["front", "ask"]])

  // The model's input cannot name an agent or a task: those come from the plugin's runtime.
  assert.equal((await call("/v1/grants", { token, body: { ...ask, agent: "patrol" }, headers: as("front") })).status, 400)
  assert.equal((await call("/v1/grants", { token, body: { ...ask, task: "x" }, headers: as("front") })).status, 400)
  const first = await call("/v1/grants", { token, body: ask, headers: as("front") })
  assert.equal(first.data.state, "requested")
  assert.equal((await call("/v1/grants", { token, body: ask, headers: as("front") })).data.id, first.data.id)
  const second = await call("/v1/grants", { token, body: ask, headers: as("front", "a".repeat(64), "call-2") })
  assert.notEqual(second.data.id, first.data.id)
  assert.equal((await call("/v1/grants", { token, body: ask, headers: { ...as("front"), "x-pirlo-call": "" } })).status, 400)

  // Another session, or another agent, cannot see the grant.
  assert.equal((await call(`/v1/grants/${first.data.id}`, { token, headers: as("front", "b".repeat(64)) })).status, 404)
  assert.equal((await call(`/v1/grants/${first.data.id}`, { token, headers: as("patrol") })).status, 404)
  // Only the owner decides.
  const decision = { decision: "approve", revision: first.data.revision }
  assert.equal((await call(`/v1/grants/${first.data.id}/decision`, { token, body: decision, headers: as("front") })).status, 404)
  // The legacy client token asks for nothing in paired mode.
  assert.equal((await call("/v1/grants", { token: CLIENT, body: { ...ask, agent: "front", task: "t" } })).status, 403)

  assert.equal((await call("/v1/sessions/end", { token, body: {}, headers: as("front") })).status, 200)
  const ended = await call(`/v1/grants/${first.data.id}`, { token, headers: as("front") })
  assert.deepEqual([ended.data.state, ended.data.reason], ["denied", "session_ended"])

  const gateway = view.gateways[0].id
  assert.equal((await call(`/v1/gateways/${gateway}/revoke`, { token: OWNER, body: {} })).status, 200)
  assert.equal((await call("/v1/access", { token, headers: as("front") })).status, 401)
  const audit = (await call("/v1/agents", { token: OWNER })).data.audit.map((e: { action: string }) => e.action)
  for (const action of ["pairing_created", "paired", "agent_enrolled", "rule_set", "gateway_revoked", "agent_removed"])
    assert.ok(audit.includes(action), action)
})
