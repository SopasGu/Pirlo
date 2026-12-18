import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Runtime } from "./controller.ts"
import type { Binding } from "./catalog.ts"
import type { Grant } from "./store.ts"

// UniFi Network beside UniFi Protect: two adapters, often on one console.
const file = (name: string) => fileURLToPath(new URL(`../services/${name}/operations.yaml`, import.meta.url))
process.env.PIRLO_SERVICES = [file("protect"), file("network")].join(",")
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")

const value = (...parts: string[]) => parts.join("-")
const KEYS = { protect: value("synthetic", "protect", "key"), network: value("synthetic", "network", "key") }
const SITE = "88f7af54-98f8-306a-a1c7-c9349722b1f6"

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

test("the Network adapter is read only and takes a canonical site UUID", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000)
  const vault = c.vault!
  const console = { service: "network", host: "192.168.1.1", port: 443 }
  for (const site of [SITE.toUpperCase(), SITE.replace(/-/g, ""), SITE + "0", "../" + SITE.slice(3), "default"])
    await assert.rejects(vault.add({ ...console, fields: { site }, key: KEYS.network }), rejected(400), site)
  const network = await vault.add({ ...console, fields: { site: SITE }, key: KEYS.network })
  // Protect on the same console is a separate item with its own provider and key.
  const protect = await vault.add({ service: "camera", host: "192.168.1.1", port: 443,
    fields: { camera: "a".repeat(24), preset: "1" }, key: KEYS.protect })
  assert.notEqual(network.provider, protect.provider)
  assert.match(network.provider, /^network-[0-9a-f]{8}$/)
  const g = c.request({ resource: network.id, operation: "clients", task: "t", agent: "a", purpose: "Who is home", seconds: 60 })
  const [endpoint] = Object.values(g.scope.policy.network_policies)[0].endpoints as Array<{
    host: string, allowed_ips: string[], rules: Array<{ allow: { method: string, path: string } }> }>
  assert.deepEqual(endpoint.rules.map(r => r.allow), [
    { method: "GET", path: `/proxy/network/integration/v1/sites/${SITE}/clients` }])
  assert.deepEqual(endpoint.allowed_ips, ["192.168.1.1/32"])
  for (const s of [c.resources().find(r => r.resource === network.id)!])
    for (const op of Object.values(s.operations))
      assert.ok(op.routes.every(r => r.method === "GET"), "every Network route is a read")
  assert.equal((await c.execute(g.id, "lab", { code: "print(1)" }).catch(e => e)).status, 409)
})
