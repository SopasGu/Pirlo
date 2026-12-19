import assert from "node:assert/strict"
import { test } from "node:test"
import { randomUUID } from "node:crypto"
import { Controller, type Runtime } from "./controller.ts"
import { Failure, Store, type Grant } from "./store.ts"
import { services } from "./catalog.ts"
import { matchesPolicy, providerRule } from "./openshell.ts"

const policy = (operation: string) => services[0].policy(operation, services[0].fixed!)

class Lab implements Runtime {
  live = new Map<string, string>()
  drift = new Set<string>()
  creations = 0
  failures = 0
  afterCreate = async () => {}
  async inventory() { return new Map(this.live) }
  code: string[] = []
  async execute(_g: Grant, code: string) {
    this.code.push(code)
    return { exit: 0, output: "ok", truncated: false }
  }
  async provision(g: Grant, check: () => void) {
    const id = "runtime-" + ++this.creations
    this.live.set(g.sandbox, id)
    await this.afterCreate()
    check()
    return id
  }
  async verify(g: Grant) {
    if (this.live.get(g.sandbox) !== g.runtimeId || this.drift.has(g.sandbox))
      throw new Error("Unexpected policy")
  }
  async remove(name: string, scope?: unknown) {
    if (scope && this.failures > 0) {
      this.failures--
      throw new Error("Gateway offline")
    }
    this.live.delete(name)
  }
}

const request = { operation: "front", task: "one", agent: "test", purpose: "Look for delivery", seconds: 60 }
const run = { code: "print('door')" }
function fixture() {
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const create = () => new Controller(store, runtime, () => time)
  const c = create()
  function approve(task: string) {
    const g = c.request({ ...request, task })
    return c.decide(g.id, { decision: "approve", revision: g.revision })
  }
  return { c, runtime, store, create, approve, advance: (ms: number) => { time += ms } }
}

const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

test("fixed scope, idempotent requests and immutable owner revision", async () => {
  const { c, runtime, store } = fixture()
  for (const change of [{ sandbox: "status" }, { approved: true }, { operation: "constructor" },
    { seconds: 301 }, { seconds: 0 }, { seconds: 0.5 }, { purpose: "\n" }, { url: "custom" }])
    assert.throws(() => c.request({ ...request, ...change }), rejected(400))
  const g = c.request(request)
  assert.match(g.sandbox, /^pirlo-[0-9a-f]{13}$/)
  assert.deepEqual(c.request(request), g)
  assert.throws(() => c.request({ ...request, operation: "status" }), rejected(409))
  const decision = { decision: "approve", revision: g.revision, seconds: 15 }
  assert.throws(() => c.decide(g.id, { ...decision, seconds: 61 }), rejected(400))
  assert.throws(() => c.decide(g.id, { ...decision, revision: "old" }), rejected(409))
  const race = await Promise.allSettled([decision, { ...decision, seconds: 60 }, { decision: "deny", revision: g.revision }]
    .map(async data => c.decide(g.id, data)))
  assert.deepEqual(race.map(r => r.status), ["fulfilled", "rejected", "rejected"])
  await c.idle()
  assert.equal(runtime.creations, 1)
  assert.equal(c.status(g.id).deadline, 16000)
  c.close(g.id, "released")
  await c.idle()
  assert.throws(() => c.decide(g.id, decision), rejected(409))
  assert.deepEqual(store.history().map(event => event.state),
    ["requested", "approved", "provisioning", "active", "closing", "closed"])
  assert.throws(() => store.db.exec("DELETE FROM activity"), /append only/)
  assert.throws(() => store.db.exec("UPDATE activity SET reason = 'changed'"), /append only/)
  assert.ok(!JSON.stringify(store.history()).includes(request.purpose))
})

test("policy comparison rejects extra provider routes, changed binary, missing policy and cross-use", () => {
  const camera = { ...policy("status").network_policies.camera, name: "camera" }
  const provider = { name: "_provider_camera" }
  const layers = { camera, _provider_camera: provider }
  const applied = { network_policies: layers, version: 1 }
  assert.ok(matchesPolicy(policy("status"), applied))
  assert.ok(!matchesPolicy(policy("front"), applied))
  assert.ok(!matchesPolicy(policy("status"), null))
  assert.ok(!matchesPolicy(policy("status"), { ...applied, network_policies: {
    ...layers, _provider_camera: { ...provider, endpoints: policy("front").network_policies.camera.endpoints },
  } }))
  camera.binaries[0].path = "/bin/sh"
  assert.ok(!matchesPolicy(policy("status"), applied))
  assert.equal(providerRule("status-api"), "_provider_status_api")
  assert.equal(providerRule("Work-"), "_provider_work")
})

test("expiry while waiting for the final acknowledgment blocks dispatch", async () => {
  const { c, runtime, advance, approve, store } = fixture()
  runtime.verify = async () => { advance(60_000) }
  const g = approve("slow")
  await c.idle()
  assert.equal(c.status(g.id).reason, "expired")
  assert.equal(runtime.live.size, 0)
  assert.ok(!store.history().some(event => event.state === "active"))
})

test("denial and approval timeout never allocate a sandbox", async () => {
  const { c, runtime, advance } = fixture()
  const denied = c.request(request)
  c.decide(denied.id, { revision: denied.revision, decision: "deny" })
  const late = c.request({ ...request, task: "late" })
  advance(120000)
  for (const g of [denied, late])
    assert.throws(() => c.decide(g.id, { revision: g.revision, decision: "approve" }), rejected(409))
  await c.idle()
  assert.equal(c.status(denied.id).state, "denied")
  assert.equal(c.status(late.id).state, "timed_out")
  assert.equal(runtime.creations, 0)
})

test("dispatch requires the exact active session and revalidates the runtime", async () => {
  const { c, runtime, store } = fixture()
  const client = "openclaw/front/session-a"
  const g = c.request(request, client)
  await assert.rejects(c.execute(g.id, client, run), rejected(409))
  c.decide(g.id, { decision: "approve", revision: g.revision })
  await c.idle()
  await assert.rejects(c.execute(g.id, "openclaw/front/session-b", run), rejected(404))
  await assert.rejects(c.execute(g.id, "openclaw/status/session-a", run), rejected(404))
  const first = c.execute(g.id, client, run)
  // A second run while one is running is told to wait (423), not that the grant ended (409).
  await assert.rejects(c.execute(g.id, client, run), rejected(423))
  assert.deepEqual(await first, { exit: 0, output: "ok", truncated: false })
  assert.deepEqual(runtime.code, [run.code])
  runtime.drift.add(g.sandbox)
  await assert.rejects(c.execute(g.id, client, run), rejected(409))
  await c.idle()
  assert.equal(c.status(g.id).reason, "verification_failed")
  const executed = store.history().filter(evt => evt.state === "executed")
  assert.deepEqual(executed.map(evt => [evt.actor, evt.reason]), [["client", "exit 0"]])
  assert.ok(!JSON.stringify(store.history()).includes("door"))
})

test("worker code must be one bounded string, checked before grant state", async () => {
  const { c, runtime } = fixture()
  const client = "openclaw/front/session-a"
  const g = c.request(request, client)
  for (const data of [{}, { code: "" }, { code: "  " }, { code: 1 }, { code: "x".repeat(8193) },
    { code: "print(1)\0" }, { ...run, sandbox: "other" }, { ...run, command: "sh" }, null, []])
    await assert.rejects(c.execute(g.id, client, data), rejected(400))
  await assert.rejects(c.execute(g.id, client, { code: "x".repeat(8192) }), rejected(409))
  // The limit counts UTF-16 code units, as the plugin does: 4,096 emoji fill it exactly.
  await assert.rejects(c.execute(g.id, client, { code: "😀".repeat(4096) }), rejected(409))
  await assert.rejects(c.execute(g.id, client, { code: "😀".repeat(4096) + "x" }), rejected(400))
  assert.deepEqual(runtime.code, [])
})

test("expiry during dispatch verification and revocation during work suppress the result", async () => {
  for (const reason of ["expired", "revoked"]) {
    const { c, runtime, approve, advance, store } = fixture()
    const g = approve("dispatch")
    await c.idle()
    let calls = 0
    if (reason === "expired") runtime.verify = async () => { advance(60_000) }
    runtime.execute = async () => {
      calls++
      c.close(g.id, "revoked")
      return { exit: 0, output: "withheld", truncated: false }
    }
    await assert.rejects(c.execute(g.id, g.client, run), rejected(409))
    await c.idle()
    assert.equal(calls, reason === "expired" ? 0 : 1)
    assert.equal(c.status(g.id).reason, reason)
    // A run that started is recorded even when its output is withheld.
    assert.equal(store.history().filter(evt => evt.state === "executed").length, calls)
    await assert.rejects(c.execute(g.id, g.client, run), rejected(409))
  }
})

for (const reason of ["expired", "revoked", "activation_failed"]) {
  test(reason + " during provisioning cleans partial resources without activation", async () => {
    const { c, store, runtime, approve, advance } = fixture()
    const g = approve("test")
    runtime.afterCreate = async () => {
      if (reason === "expired") advance(60000)
      if (reason === "revoked") c.close(g.id, "revoked")
      if (reason === "activation_failed") runtime.drift.add(g.sandbox)
    }
    await c.idle()
    assert.equal(c.status(g.id).state, "closed")
    assert.equal(c.status(g.id).reason, reason)
    assert.equal(runtime.live.size, 0)
    assert.ok(!store.history().some(event => event.state === "active"))
  })
}

test("scheduled expiry keeps failed cleanup visible, then retries exactly once", async () => {
  const { c, store, runtime, approve, advance } = fixture()
  const g = approve("test")
  await c.idle()
  runtime.failures = 1
  advance(60000)
  c.tick()
  await c.idle()
  assert.equal(c.status(g.id).state, "cleanup_unconfirmed")
  assert.equal(runtime.live.size, 1)
  c.tick()
  c.tick()
  await c.idle()
  assert.equal(c.status(g.id).state, "closed")
  assert.equal(runtime.live.size, 0)
  assert.equal(store.history().filter(e => e.state === "closed").length, 1)
})

test("two restarts reconcile interrupted, changed, missing and orphan resources without extending a sibling", async () => {
  const { c, create, store, runtime, approve, advance } = fixture()
  const [valid, mismatch, interrupted, replaced, missing] = ["valid", "drift", "partial", "swap", "missing"].map(approve)
  await c.idle()
  const sibling = c.status(valid.id)
  store.save({ ...interrupted, state: "provisioning" }, 1000, "controller")
  runtime.live.set("pirlo-" + randomUUID().replaceAll("-", "").slice(0, 13), "orphan")
  runtime.live.set("unmanaged", "other")
  runtime.live.set(replaced.sandbox, "other-runtime")
  runtime.live.delete(missing.sandbox)
  runtime.drift.add(mismatch.sandbox)
  runtime.failures = 1
  advance(5000)
  await create().recover()
  assert.ok(store.all().some(g => g.state === "cleanup_unconfirmed"))
  await create().recover()
  assert.deepEqual(store.get(valid.id), sibling)
  assert.equal(runtime.creations, 5)
  assert.equal(store.get(interrupted.id).reason, "interrupted")
  for (const g of [mismatch, replaced, missing]) assert.equal(store.get(g.id).reason, "verification_failed")
  assert.deepEqual([...runtime.live.keys()], [valid.sandbox, "unmanaged"])
})

test("a run's files come back to the agent and only their count and size are recorded", async () => {
  const { c, runtime, store } = fixture()
  const client = "openclaw/front/session-a"
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(2000)])
  runtime.execute = async () => ({ exit: 0, output: "saved", truncated: false,
    files: [{ name: "door.png", type: "image/png", size: png.length, data: png.toString("base64") }] })
  const g = c.request(request, client)
  c.decide(g.id, { decision: "approve", revision: g.revision })
  await c.idle()
  const result = await c.execute(g.id, client, run)
  assert.equal(result.files![0].name, "door.png")
  const executed = store.history().filter(evt => evt.state === "executed")
  assert.deepEqual(executed.map(evt => evt.reason), ["exit 0 · 1 file, 2 KB"])
  assert.ok(!JSON.stringify(store.history()).includes(png.toString("base64").slice(0, 40)))
})
