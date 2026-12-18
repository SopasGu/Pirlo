import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Runtime } from "./controller.ts"
import type { Binding } from "./catalog.ts"
import type { Grant } from "./store.ts"

// The catalog reads PIRLO_SERVICE at import. node --test runs each file in its own process.
process.env.PIRLO_SERVICE = fileURLToPath(new URL("../services/protect/operations.yaml", import.meta.url))
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")

// Synthetic values built at run time, so no literal in this file looks like a credential.
const KEY = ["synthetic", "first", "value"].join("-")
const NEXT = ["synthetic", "second", "value"].join("-")
const PLANTED = ["planted", "outside", "value"].join("-")
const camera = "0123456789abcdef01234567"
const item = { host: "192.168.1.20", port: 443, fields: { camera, preset: "1" } }

class Lab implements Runtime {
  live = new Map<string, string>()
  providers = new Map<string, { key: string, version: number, type: string, id?: string }>()
  ids = 0
  failDelete = 0
  probes: Array<{ binding: Binding, name: string }> = []
  probeResult = "ok"
  holdProbe?: Promise<void>
  failRemove = 0
  removed: string[] = []
  creations = 0
  async inventory() { return new Map(this.live) }
  async execute() { return { exit: 0, output: "ok", truncated: false } }
  async provision(g: Grant) {
    const id = "runtime-" + ++this.creations
    this.live.set(g.sandbox, id)
    return id
  }
  async verify(g: Grant) {
    if (this.live.get(g.sandbox) !== g.runtimeId) throw new Error("Unexpected policy")
  }
  async remove(name: string, _scope?: unknown) {
    if (this.failRemove > 0) {
      this.failRemove--
      throw new Error("Gateway offline")
    }
    this.removed.push(name)
    this.live.delete(name)
  }
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: p.id ?? "planted-" + provider, type: p.type, keys: ["PROTECT_API_KEY"], version: p.version }
  }
  async storeCredential(provider: string, key: string, update: boolean) {
    const current = this.providers.get(provider)
    if (update !== !!current) throw new Error("OpenShell refused")
    this.providers.set(provider, { key, version: (current?.version ?? 0) + 1, type: "pirlo-protect",
      id: current?.id ?? "id-" + ++this.ids })
  }
  async deleteCredential(provider: string) {
    if (this.failDelete > 0 && this.failDelete--) throw new Error("Gateway offline")
    this.providers.delete(provider)
  }
  async probe(binding: Binding, name: string) {
    this.probes.push({ binding, name })
    await this.holdProbe
    return this.probeResult
  }
}

function fixture() {
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const c = new Controller(store, runtime, () => time)
  const request = (task: string) => c.request({ operation: "front", task, agent: "front", purpose: "Check the door", seconds: 60 })
  return { c, runtime, store, request, advance: (ms: number) => { time += ms } }
}

const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

// Everything Pirlo keeps: every table, every row.
function dump(store: InstanceType<typeof Store>) {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
  return JSON.stringify(tables.map(t => store.db.prepare(`SELECT * FROM ${String(t.name)}`).all()))
}

test("adding checks the destination, fields and key, and keeps only metadata", async () => {
  const { c, runtime, store } = fixture()
  const vault = c.vault!
  for (const bad of [
    { ...item, host: "8.8.8.8" }, { ...item, host: "camera.local" }, { ...item, host: "127.0.0.1" },
    { ...item, host: "169.254.169.254" }, { ...item, host: "192.168.1.20:443" }, { ...item, port: 7443 },
    { ...item, fields: { camera: "front-door", preset: "1" } }, { ...item, fields: { camera } },
    { ...item, fields: { camera, preset: "1", path: "x" } }, { ...item, fields: { camera, preset: "123" } },
  ]) await assert.rejects(vault.add({ ...bad, key: KEY }), rejected(400), JSON.stringify(bad))
  for (const key of ["short", "has space in it", "line\nbreak-1234", 12345678, "é".repeat(10)])
    await assert.rejects(vault.add({ ...item, key }), rejected(400))
  await assert.rejects(vault.add({ ...item, key: KEY, extra: 1 }), rejected(400))
  assert.equal(runtime.providers.size, 0)

  const added = await vault.add({ ...item, key: KEY })
  assert.equal(runtime.providers.get(added.provider)?.key, KEY)
  assert.ok(!JSON.stringify(added).includes(KEY) && !("openshell" in added))
  assert.ok(!dump(store).includes(KEY))
  assert.ok(!JSON.stringify(vault.view()).includes(KEY))
  assert.deepEqual(vault.view().events.map(e => [e.action, e.result]), [["adding", "pending"], ["added", "ok"]])
  await assert.rejects(vault.add({ ...item, key: NEXT }), rejected(409))
  assert.equal(runtime.providers.get(added.provider)?.key, KEY)
})

test("a provider Pirlo did not create is never adopted", async () => {
  const { c, runtime } = fixture()
  // Whatever name Pirlo picks, OpenShell already has a provider there.
  let planted = ""
  runtime.credential = async (provider: string) => {
    planted = provider
    return { id: "planted", type: "pirlo-protect", keys: ["PROTECT_API_KEY"], version: 7 }
  }
  await assert.rejects(c.vault!.add({ ...item, key: KEY }), rejected(409))
  assert.match(planted, /^camera-[0-9a-f]{8}$/)
  assert.equal(runtime.providers.size, 0)
  assert.deepEqual(c.vault!.view().items, [])
  assert.throws(() => c.defaultResource(), rejected(409))
})

test("grants bind the owner's destination, fields and credential revision", async () => {
  const { c, request } = fixture()
  assert.throws(() => request("early"), rejected(409))
  const added = await c.vault!.add({ ...item, key: KEY })
  const g = request("one")
  assert.deepEqual(g.scope.credential, { item: added.id, revision: added.revision })
  const endpoint = g.scope.policy.network_policies[added.provider].endpoints[0] as {
    host: string, allowed_ips: string[], rules: Array<{ allow: { path: string } }>, credential_binding?: { provider: string } }
  assert.equal(endpoint.host, "192.168.1.20")
  assert.deepEqual(endpoint.allowed_ips, ["192.168.1.20/32"])
  assert.deepEqual(endpoint.rules.map(r => r.allow.path), [
    `/proxy/protect/integration/v1/cameras/${camera}/ptz/goto/1`,
    `/proxy/protect/integration/v1/cameras/${camera}/snapshot`,
  ])
  assert.equal(endpoint.credential_binding?.provider, added.provider)
  assert.match(added.provider, /^camera-[0-9a-f]{8}$/)
})

test("rotate and remove wait for every grant to close, and stale requests are closed", async () => {
  const { c, runtime, request } = fixture()
  const vault = c.vault!
  const added = await vault.add({ ...item, key: KEY })
  const active = request("active")
  c.decide(active.id, { decision: "approve", revision: active.revision })
  await c.idle()
  assert.equal(c.status(active.id).state, "active")
  const stale = request("stale")
  await assert.rejects(vault.rotate(added.id, { key: NEXT }), rejected(409))
  await assert.rejects(vault.remove(added.id, {}), rejected(409))
  c.close(active.id, "revoked")
  assert.equal(c.status(active.id).state, "closing")
  await assert.rejects(vault.rotate(added.id, { key: NEXT }), rejected(409))
  await c.idle()
  assert.equal(c.status(active.id).state, "closed")

  const rotated = await vault.rotate(added.id, { key: NEXT })
  assert.equal(runtime.providers.get(added.provider)?.key, NEXT)
  assert.notEqual(rotated.revision, added.revision)
  assert.equal(c.status(stale.id).state, "denied")
  assert.equal(c.status(stale.id).reason, "credential_changed")
  assert.throws(() => c.decide(stale.id, { decision: "approve", revision: stale.revision }), rejected(409))
  await assert.rejects(vault.rotate("00000000-0000-4000-8000-000000000000", { key: NEXT }), rejected(404))

  const pending = request("pending")
  await vault.remove(added.id, {})
  assert.equal(runtime.providers.size, 0)
  assert.equal(c.status(pending.id).reason, "credential_changed")
  assert.throws(() => request("after"), rejected(409))
  assert.deepEqual(vault.view().items, [])
  assert.deepEqual(vault.view().events.map(e => e.action), ["adding", "added", "rotated", "removed"])
})

test("a change made outside Pirlo closes grants and blocks new ones until the owner rotates", async () => {
  const { c, runtime, request } = fixture()
  const vault = c.vault!
  const added = await vault.add({ ...item, key: KEY })
  const g = request("one")
  c.decide(g.id, { decision: "approve", revision: g.revision })
  await c.idle()
  runtime.providers.get(added.provider)!.version++
  await assert.rejects(c.execute(g.id, "lab", { code: "print(1)" }), rejected(409))
  assert.equal(c.status(g.id).reason, "credential_changed")
  assert.throws(() => request("two"), rejected(409))
  assert.equal(vault.view().items[0].mismatch, true)
  await c.idle()
  await vault.rotate(added.id, { key: NEXT })
  assert.equal(vault.view().items[0].mismatch, undefined)
  assert.ok(request("three"))
})

test("startup reconciliation fails closed when OpenShell lost the provider", async () => {
  const { c, runtime, store } = fixture()
  await c.vault!.add({ ...item, key: KEY })
  runtime.providers.clear()
  const restarted = new Controller(store, runtime, () => 2000)
  await restarted.recover()
  assert.throws(() => restarted.binding(restarted.defaultResource()), rejected(409))
  assert.equal(restarted.vault!.view().events.at(-1)?.result, "changed_outside_pirlo")
})

test("a test request runs through OpenShell and blocks changes until its sandbox is gone", async () => {
  const { c, runtime } = fixture()
  const vault = c.vault!
  const added = await vault.add({ ...item, key: KEY })
  let release!: () => void
  runtime.holdProbe = new Promise(resolve => { release = resolve })
  assert.deepEqual(vault.test(added.id, {}), { testing: added.id })
  assert.throws(() => vault.test(added.id, {}), rejected(409))
  await assert.rejects(vault.rotate(added.id, { key: NEXT }), rejected(409))
  release()
  await vault.job
  assert.equal(runtime.probes[0].binding.revision, added.revision)
  assert.match(runtime.probes[0].name, /^pirlo-[0-9a-f]{13}$/)
  assert.deepEqual(vault.view().items[0].test, { at: 1000, result: "ok" })

  runtime.probe = async () => {
    const error = new Error("Test sandbox removal unconfirmed")
    error.name = "CleanupUnconfirmed"
    throw error
  }
  vault.test(added.id, {})
  await vault.job
  assert.equal(vault.busy.get(added.id), "cleanup")
  await assert.rejects(vault.remove(added.id, {}), rejected(409))
  runtime.failRemove = 1
  await vault.tick()
  assert.equal(vault.busy.get(added.id), "cleanup")
  await vault.tick()
  assert.equal(vault.busy.get(added.id), undefined)
  await vault.remove(added.id, {})
})

test("a failed add never strands a key out of the owner's sight", async () => {
  const { c, runtime, store } = fixture()
  const vault = c.vault!
  // OpenShell stored the key, then could not be read back or cleaned up.
  runtime.failDelete = 1
  const original = runtime.credential.bind(runtime)
  let reads = 0
  runtime.credential = async (provider: string) => {
    // The first read is the "never adopt" check. The second reads back the new provider.
    if (++reads === 2) throw new Error("Gateway offline")
    return original(provider)
  }
  await assert.rejects(vault.add({ ...item, key: KEY }), rejected(502))
  const [left] = vault.view().items
  assert.equal(left.mismatch, true)
  assert.equal(vault.view().events.at(-1)?.result, "cleanup_needed")
  assert.ok(!dump(store).includes(KEY))
  assert.throws(() => c.binding(left.id), rejected(409))
  await assert.rejects(vault.rotate(left.id, { key: NEXT }), rejected(409))
  await vault.remove(left.id, {})
  assert.equal(runtime.providers.size, 0)
  assert.deepEqual(vault.view().items, [])

  runtime.credential = original
  const added = await vault.add({ ...item, key: KEY })
  assert.equal(added.mismatch, undefined)
})

test("rotation never adopts a provider that someone else recreated", async () => {
  const { c, runtime } = fixture()
  const vault = c.vault!
  const added = await vault.add({ ...item, key: KEY })
  runtime.providers.set(added.provider, { key: PLANTED, version: 1, type: "pirlo-protect", id: "someone-else" })
  await assert.rejects(vault.rotate(added.id, { key: NEXT }), rejected(409))
  assert.equal(runtime.providers.get(added.provider)?.key, PLANTED)
  assert.equal(vault.view().items[0].mismatch, true)
  assert.equal(vault.view().events.at(-1)?.result, "foreign_provider")
  await vault.remove(added.id, {})
  assert.equal(runtime.providers.size, 0)
})

test("an outside change closes live grants without waiting for the worker", async () => {
  const { c, runtime, request, advance } = fixture()
  const added = await c.vault!.add({ ...item, key: KEY })
  const g = request("one")
  c.decide(g.id, { decision: "approve", revision: g.revision })
  await c.idle()
  assert.equal(c.status(g.id).state, "active")
  runtime.providers.get(added.provider)!.version++
  advance(15_000)
  await c.vault!.tick()
  await new Promise(resolve => setImmediate(resolve))
  await c.idle()
  assert.equal(c.status(g.id).reason, "credential_changed")
  assert.equal(c.status(g.id).state, "closed")
})

test("a saved destination that no longer fits the adapter is refused", async () => {
  const { c, store, request } = fixture()
  const added = await c.vault!.add({ ...item, key: KEY })
  const saved = store.vaultItems()[0]
  store.vault(added.id, { ...saved, host: "host.openshell.internal" }, 2000, "edited", "test")
  assert.throws(() => request("one"), rejected(409))
  store.vault(added.id, { ...saved, adapter: "pirlo-other" }, 2000, "edited", "test")
  assert.throws(() => request("two"), rejected(409))
  store.vault(added.id, saved, 2000, "edited", "test")
  assert.ok(request("three"))
})
