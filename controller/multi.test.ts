import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Runtime } from "./controller.ts"
import type { Binding } from "./catalog.ts"
import type { Grant } from "./store.ts"

// Two adapters in one controller. node --test runs each file in its own process.
const file = (name: string) => fileURLToPath(new URL(`../services/${name}/operations.yaml`, import.meta.url))
process.env.PIRLO_SERVICES = [fileURLToPath(new URL("./testdata/protect-fields.yaml", import.meta.url)), file("status-lab")].join(",")
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")

const value = (...parts: string[]) => parts.join("-")
const KEYS = { north: value("synthetic", "north", "console"), south: value("synthetic", "south", "console"),
  status: value("synthetic", "status", "token"), next: value("synthetic", "next", "value") }
const camera = (n: number) => String(n).repeat(24)

class Lab implements Runtime {
  live = new Map<string, string>()
  providers = new Map<string, { key: string, version: number, type: string, id: string, variable: string }>()
  attached = new Map<string, string>()
  ids = 0
  async inventory() { return new Map(this.live) }
  async execute(g: Grant) {
    // What the sandbox would hold: the one provider its grant names, never another.
    return { exit: 0, output: this.providers.get(g.scope.provider)!.key, truncated: false }
  }
  async provision(g: Grant) {
    const id = "runtime-" + ++this.ids
    this.live.set(g.sandbox, id)
    this.attached.set(g.sandbox, g.scope.provider)
    return id
  }
  async verify(g: Grant) {
    if (this.live.get(g.sandbox) !== g.runtimeId || this.attached.get(g.sandbox) !== g.scope.provider)
      throw new Error("Unexpected policy")
  }
  async remove(name: string) {
    this.live.delete(name)
    this.attached.delete(name)
  }
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: p.id, type: p.type, keys: [p.variable], version: p.version }
  }
  async storeCredential(provider: string, key: string, update: boolean, profile: string, variable: string) {
    const current = this.providers.get(provider)
    if (update !== !!current) throw new Error("OpenShell refused")
    this.providers.set(provider, { key, version: (current?.version ?? 0) + 1, type: profile, variable,
      id: current?.id ?? "id-" + ++this.ids })
  }
  async deleteCredential(provider: string) { this.providers.delete(provider) }
  async probe(_b: Binding) { return "ok" }
}

const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

async function fixture() {
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const c = new Controller(store, runtime, () => time)
  const vault = c.vault!
  const north = await vault.add({ service: "camera", host: "192.168.1.20", port: 443,
    fields: { camera: camera(1), preset: "1" }, key: KEYS.north })
  const south = await vault.add({ service: "camera", host: "192.168.1.21", port: 443,
    fields: { camera: camera(2), preset: "2" }, key: KEYS.south })
  const status = await vault.add({ service: "status-api", host: "host.openshell.internal", port: 18769,
    fields: { site: "north" }, key: KEYS.status })
  let n = 0
  const grant = async (resource: string, operation: string) => {
    const g = c.request({ resource, operation, task: "t" + ++n, agent: "a", purpose: "Check", seconds: 60 })
    c.decide(g.id, { decision: "approve", revision: g.revision })
    await c.idle()
    return c.status(g.id)
  }
  return { c, runtime, store, vault, north, south, status, grant, advance: (ms: number) => { time += ms } }
}

test("two services and two consoles of one adapter hold separate providers and grants at once", async () => {
  const { c, runtime, north, south, status, grant } = await fixture()
  assert.equal(new Set([north.provider, south.provider, status.provider]).size, 3)
  assert.match(north.provider, /^camera-[0-9a-f]{8}$/)
  assert.match(status.provider, /^status-api-[0-9a-f]{8}$/)
  // A request must name its resource when there is more than one.
  assert.throws(() => c.request({ operation: "front", task: "x", agent: "a", purpose: "Check", seconds: 60 }), rejected(400))
  // An operation must belong to the resource's service.
  assert.throws(() => c.request({ resource: status.id, operation: "front", task: "y", agent: "a", purpose: "Check",
    seconds: 60 }), rejected(400))
  assert.throws(() => c.request({ resource: "service:camera", operation: "front", task: "z", agent: "a",
    purpose: "Check", seconds: 60 }), rejected(404))

  const a = await grant(north.id, "front")
  const b = await grant(south.id, "front")
  const s = await grant(status.id, "read")
  for (const g of [a, b, s]) assert.equal(g.state, "active")
  assert.equal(runtime.live.size, 3)
  // Each sandbox carries one provider, one item revision and one operation.
  assert.deepEqual([a, b, s].map(g => [g.scope.provider, g.scope.credential?.item, g.scope.operation]),
    [[north.provider, north.id, "front"], [south.provider, south.id, "front"], [status.provider, status.id, "read"]])
  const hosts = [a, b].map(g => Object.values(g.scope.policy.network_policies)[0].endpoints[0].host)
  assert.deepEqual(hosts, ["192.168.1.20", "192.168.1.21"])
  // Each run sees only its own console's key.
  assert.equal((await c.execute(a.id, "lab", { code: "print(1)" })).output, KEYS.north)
  assert.equal((await c.execute(b.id, "lab", { code: "print(1)" })).output, KEYS.south)
  assert.equal((await c.execute(s.id, "lab", { code: "print(1)" })).output, KEYS.status)
})

test("changes, tests and outside drift are scoped to one item", async () => {
  const { c, runtime, vault, north, south, grant, advance } = await fixture()
  const a = await grant(north.id, "front")
  // The north console has a live grant; the south console can still rotate, test and be removed.
  await assert.rejects(vault.rotate(north.id, { key: KEYS.next }), rejected(409))
  const rotated = await vault.rotate(south.id, { key: KEYS.next })
  assert.notEqual(rotated.revision, south.revision)
  vault.test(south.id, {})
  vault.test(north.id, {})
  assert.throws(() => vault.test(south.id, {}), rejected(409))
  await vault.job
  await new Promise(resolve => setImmediate(resolve))
  // Drift on south closes nothing on north.
  const b = await grant(south.id, "front")
  runtime.providers.get(south.provider)!.version++
  advance(15_000)
  await vault.tick()
  await new Promise(resolve => setImmediate(resolve))
  await c.idle()
  assert.equal(c.status(b.id).reason, "credential_changed")
  assert.equal(c.status(a.id).state, "active")
  assert.throws(() => c.request({ resource: south.id, operation: "front", task: "late", agent: "a", purpose: "Check",
    seconds: 60 }), rejected(409))
  assert.ok(c.request({ resource: north.id, operation: "front", task: "fine", agent: "a", purpose: "Check", seconds: 60 }))
  // The same console cannot be added twice.
  await assert.rejects(vault.add({ service: "camera", host: "192.168.1.20", port: 443,
    fields: { camera: camera(1), preset: "1" }, key: KEYS.next }), rejected(409))
})

test("a restart re-checks every live grant against its own item and closes ones recorded in another shape", async () => {
  const { c, runtime, store, north, status, grant } = await fixture()
  const a = await grant(north.id, "front")
  const s = await grant(status.id, "read")
  // A grant saved by an older controller, before scopes named their service and resource.
  const old = { ...s, id: "00000000-0000-4000-8000-000000000001", sandbox: "pirlo-0000000000001",
    asserted: { ...s.asserted, task: "older" },
    scope: { ...s.scope, serviceId: undefined, resource: undefined } } as unknown as Grant
  store.save(old, 1500, "controller")
  runtime.live.set(old.sandbox, old.runtimeId!)
  const restarted = new Controller(store, runtime, () => 2000)
  await restarted.recover()
  assert.equal(restarted.status(a.id).state, "active")
  assert.equal(restarted.status(s.id).state, "active")
  assert.equal(restarted.status(old.id).reason, "verification_failed")
  assert.ok(!runtime.live.has(old.sandbox))
})

test("paired rules name one Vault item, and removing the item takes its rules along", async () => {
  const runtime = new Lab()
  const c = new Controller(new Store(":memory:"), runtime, () => 1000, true)
  const vault = c.vault!
  const north = await vault.add({ service: "camera", host: "192.168.1.20", port: 443,
    fields: { camera: camera(1), preset: "1" }, key: KEYS.north })
  const south = await vault.add({ service: "camera", host: "192.168.1.21", port: 443,
    fields: { camera: camera(2), preset: "2" }, key: KEYS.south })
  const agents = c.agents!
  const gateway = agents.gateway(agents.pair({ code: agents.pairing().code, name: "home" }).token)!
  const [{ enrollment }] = agents.sync(gateway, { agents: ["front"] })
  const agent = agents.agent(enrollment)!
  // These checks are about rules; first-time asks have their own test.
  agents.setFirstAsk({ on: false })
  assert.deepEqual(c.resources().map(r => r.resource).sort(), [north.id, south.id].sort())
  c.setRule({ agent: agent.id, resource: north.id, operation: "front", mode: "auto", seconds: 60, hours: 1, revision: "" })
  const ask = (resource: string, call: string) => c.request({ resource, operation: "front", purpose: "Check", seconds: 60,
    agent: agent.name, task: call }, "gw/" + gateway.id + "/" + agent.id + "/s", agent)
  const g = ask(north.id, "one")
  assert.equal(g.state, "approved")
  // The rule on the north console says nothing about the south one.
  assert.throws(() => ask(south.id, "two"), rejected(403))
  await c.idle()
  c.close(g.id, "revoked")
  await c.idle()
  await vault.remove(north.id, {})
  assert.deepEqual(agents.rules(), [])
})
