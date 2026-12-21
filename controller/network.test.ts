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
const DEVICE = "0b6c2f4e-1d3a-4f5b-8c7d-9e0f1a2b3c4d"
const CAMERA = "0123456789abcdef01234567"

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
  // The consoles' own lists: one switch, one camera.
  async choices(_b: Binding, _name: string, route: { path: string }) {
    if (route.path === `/proxy/network/integration/v1/sites/${SITE}/devices`)
      return { result: "ok", options: [[DEVICE, "Office switch"]] }
    if (route.path === "/proxy/protect/integration/v1/cameras") return { result: "ok", options: [[CAMERA, "Driveway"]] }
    return { result: "unexpected_status" }
  }
}

const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

const rules = (g: { scope: { policy: { network_policies: Record<string, { endpoints: unknown[] }> } } }) =>
  (Object.values(g.scope.policy.network_policies)[0].endpoints[0] as { rules: Array<{ allow: { method: string, path: string } }> })
    .rules.map(r => r.allow.method + " " + r.allow.path)
const N = "/proxy/network/integration/v1", P = "/proxy/protect/integration/v1"

test("the Network adapter takes a canonical site UUID and keeps each console's key apart", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000)
  const vault = c.vault!
  const console = { service: "network", host: "192.168.1.1", port: 443 }
  for (const site of [SITE.toUpperCase(), SITE.replace(/-/g, ""), SITE + "0", "../" + SITE.slice(3), "default"])
    await assert.rejects(vault.add({ ...console, fields: { site }, key: KEYS.network }), rejected(400), site)
  const network = await vault.add({ ...console, fields: { site: SITE }, key: KEYS.network })
  // Protect on the same console is a separate item with its own provider and key. It has no setup fields.
  await assert.rejects(vault.add({ service: "camera", host: "192.168.1.1", port: 443, fields: { camera: CAMERA },
    key: KEYS.protect }), rejected(400))
  const protect = await vault.add({ service: "camera", host: "192.168.1.1", port: 443, key: KEYS.protect })
  assert.notEqual(network.provider, protect.provider)
  assert.match(network.provider, /^network-[0-9a-f]{8}$/)
  const g = c.request({ resource: network.id, operation: "view", task: "t", agent: "a", purpose: "Who is home", seconds: 60 })
  // Without a device named, the grant opens the site-wide reads only.
  assert.deepEqual(rules(g), [`GET ${N}/info`, `GET ${N}/sites`, `GET ${N}/sites/${SITE}/devices`, `GET ${N}/sites/${SITE}/clients`])
  const [endpoint] = Object.values(g.scope.policy.network_policies)[0].endpoints as Array<{ allowed_ips: string[] }>
  assert.deepEqual(endpoint.allowed_ips, ["192.168.1.1/32"])
  assert.equal((await c.execute(g.id, "lab", { code: "print(1)" }).catch(e => e)).status, 409)
})

test("a request names its values: checked, on the device's list, shown by name, and the only routes opened", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000)
  const vault = c.vault!
  const network = await vault.add({ service: "network", host: "192.168.1.1", port: 443, fields: { site: SITE }, key: KEYS.network })
  const protect = await vault.add({ service: "camera", host: "192.168.1.1", port: 443, key: KEYS.protect })
  let task = 0
  const ask = (resource: string, operation: string, values?: unknown) => c.request({ resource, operation,
    task: "t" + ++task, agent: "a", purpose: "Check", seconds: 60, ...(values ? { values } : {}) })
  // Before Pirlo has read the device's list, no listed value can be named.
  assert.throws(() => ask(network.id, "restart", { device: DEVICE }), rejected(422))
  vault.test(network.id, {})
  await vault.job
  vault.test(protect.id, {})
  await vault.job
  assert.deepEqual(vault.get(network.id).lists?.device.options, [{ id: DEVICE, label: "Office switch" }])
  assert.equal(vault.get(network.id).test?.result, "ok")
  const restart = ask(network.id, "restart", { device: DEVICE })
  assert.deepEqual(rules(restart), [`POST ${N}/sites/${SITE}/devices/${DEVICE}/actions`, `GET ${N}/sites/${SITE}/devices/${DEVICE}`])
  assert.deepEqual(restart.names, { device: "Office switch" })
  assert.deepEqual(restart.scope.values, { device: DEVICE })
  // The owner approves exactly what was asked: the recomputed scope still matches.
  assert.equal(c.decide(restart.id, { revision: restart.revision, decision: "approve" }).state, "approved")
  const view = ask(network.id, "view", { device: DEVICE })
  assert.ok(rules(view).includes(`GET ${N}/sites/${SITE}/devices/${DEVICE}/statistics/latest`))
  assert.deepEqual(rules(ask(network.id, "power_cycle", { device: DEVICE, port: "7" })),
    [`POST ${N}/sites/${SITE}/devices/${DEVICE}/interfaces/ports/7/actions`, `GET ${N}/sites/${SITE}/devices/${DEVICE}`])
  for (const values of [undefined, {}, { device: "0b6c2f4e-0000-4f5b-8c7d-9e0f1a2b3c4d" }])
    assert.throws(() => ask(network.id, "restart", values), rejected(values?.device ? 422 : 400))
  for (const values of [{ device: "../admin" }, { device: DEVICE.toUpperCase() }, { device: DEVICE, port: "1" },
      { device: DEVICE, site: SITE }, { device: 7 }, [DEVICE], "x"])
    assert.throws(() => ask(network.id, "restart", values), rejected(400), JSON.stringify(values))
  for (const port of ["", "1a", "1234", "-1"])
    assert.throws(() => ask(network.id, "power_cycle", { device: DEVICE, port }), rejected(400), port)
  // Protect: the camera list read, any listed camera; a position is a slot number the agent names.
  assert.deepEqual(rules(ask(protect.id, "view")), [`GET ${P}/meta/info`, `GET ${P}/nvrs`, `GET ${P}/cameras`])
  assert.deepEqual(rules(ask(protect.id, "move", { camera: CAMERA, position: "2" })),
    [`POST ${P}/cameras/${CAMERA}/ptz/goto/2`, `GET ${P}/cameras/${CAMERA}/snapshot`])
  assert.throws(() => ask(protect.id, "move", { camera: CAMERA }), rejected(400))
  assert.throws(() => ask(protect.id, "move", { camera: "fedcba9876543210fedcba98", position: "2" }), rejected(422))
  // A retried request must name the same values.
  const again = { resource: protect.id, operation: "move", task: "same", agent: "a", purpose: "Check", seconds: 60 }
  c.request({ ...again, values: { camera: CAMERA, position: "1" } })
  assert.throws(() => c.request({ ...again, values: { camera: CAMERA, position: "3" } }), rejected(409))
})

test("a request may name a list of values or any value: one exact route per value, or one non-empty segment", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000)
  const vault = c.vault!
  const protect = await vault.add({ service: "camera", host: "192.168.1.1", port: 443, key: KEYS.protect })
  vault.test(protect.id, {})
  await vault.job
  let task = 0
  const ask = (values: unknown) => c.request({ resource: protect.id, operation: "move",
    task: "t" + ++task, agent: "a", purpose: "Find the front door", seconds: 60, values })
  // A list: each value its own exact route, in the agent's order.
  const list = ask({ camera: CAMERA, position: ["1", "3", "6"] })
  assert.deepEqual(rules(list), [`POST ${P}/cameras/${CAMERA}/ptz/goto/1`, `POST ${P}/cameras/${CAMERA}/ptz/goto/3`,
    `POST ${P}/cameras/${CAMERA}/ptz/goto/6`, `GET ${P}/cameras/${CAMERA}/snapshot`])
  assert.deepEqual(list.scope.values, { camera: CAMERA, position: ["1", "3", "6"] })
  // Any value of an unlisted input: one path segment of at least one character (?*, never a bare *).
  const any = ask({ camera: CAMERA, position: "*" })
  assert.deepEqual(rules(any), [`POST ${P}/cameras/${CAMERA}/ptz/goto/?*`, `GET ${P}/cameras/${CAMERA}/snapshot`])
  assert.equal(any.scope.values?.position, "*")
  // Any value of a listed input is the device's whole list, each opened exactly and shown by name.
  const camera = ask({ camera: "*", position: "2" })
  assert.equal(camera.scope.values?.camera, CAMERA)
  assert.deepEqual(camera.names, { camera: "Driveway" })
  assert.deepEqual(rules(camera), [`POST ${P}/cameras/${CAMERA}/ptz/goto/2`, `GET ${P}/cameras/${CAMERA}/snapshot`])
  // The owner approves the list as asked.
  assert.equal(c.decide(list.id, { revision: list.revision, decision: "approve" }).state, "approved")
  // A list of one is that value, and repeats are dropped: the shape of the request does not matter.
  for (const position of [["4"], ["4", "4"]]) {
    const one = ask({ camera: [CAMERA], position })
    assert.deepEqual(one.scope.values, { camera: CAMERA, position: "4" }, JSON.stringify(position))
    assert.deepEqual(rules(one), [`POST ${P}/cameras/${CAMERA}/ptz/goto/4`, `GET ${P}/cameras/${CAMERA}/snapshot`])
  }
  assert.deepEqual(ask({ camera: CAMERA, position: ["5", "6", "5"] }).scope.values?.position, ["5", "6"])
  // Empty lists, more than 20, wrong formats and glob characters are refused, with a reason that names the
  // input and its rule and never repeats what was sent.
  const many = Array.from({ length: 21 }, (_, i) => String(i))
  const refusal = (values: unknown) => {
    try {
      ask(values)
    } catch (error) {
      assert.ok(error instanceof Failure)
      return error
    }
    assert.fail("accepted " + JSON.stringify(values))
  }
  for (const position of [[], many, ["1", "x"], "**", "?*", "1*", ["*", "2"], [["1"], "2"], "x9q"]) {
    const error = refusal({ camera: CAMERA, position })
    assert.equal(error.status, 400, JSON.stringify(position))
    assert.match(error.reason ?? "", /\bposition\b/, JSON.stringify(position))
    assert.doesNotMatch(error.reason ?? "", /x9q|\?\*|1\*/, JSON.stringify(position))
  }
  assert.match(refusal({ camera: CAMERA, position: "x9q" }).reason!, /position takes digits text of \d+ to \d+ characters, a list of up to 20, or "\*" for any value/)
  assert.match(refusal({ camera: CAMERA, position: many }).reason!, /more than 20 values: give "\*"/)
  assert.match(refusal({ camera: CAMERA }).reason!, /values must name position/)
  assert.match(refusal({ camera: CAMERA, position: "1", nope: "1" }).reason!, /does not have; its inputs: camera, position/)
  // Every value in a list must be on the device's list.
  const unlisted = refusal({ camera: [CAMERA, "fedcba9876543210fedcba98"], position: "2" })
  assert.equal(unlisted.status, 422)
  assert.match(unlisted.reason!, /A value in camera is not on the device's list/)
  assert.doesNotMatch(unlisted.reason!, /fedcba/)
})

test("an Automatic rule covers one value at a time: a list or any value always waits for the owner", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000, true)
  const agents = c.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const gateway = agents.gateway(token)!
  const [main] = agents.sync(gateway, { agents: ["main"] }).map(a => agents.agent(a.enrollment)!)
  const protect = await c.vault!.add({ service: "camera", host: "192.168.1.1", port: 443, key: KEYS.protect })
  c.vault!.test(protect.id, {})
  await c.vault!.job
  c.setRule({ agent: main.id, resource: protect.id, operation: "move", mode: "auto", seconds: 60, hours: 1, revision: "" })
  const ask = (task: string, position: unknown) => c.request({ resource: protect.id, operation: "move", task,
    agent: "main", purpose: "Find the front door", seconds: 60, values: { camera: CAMERA, position } },
    "gw/" + gateway.id + "/" + main.id + "/" + "a".repeat(64), main)
  // One value, also when sent as a list of one, runs at once.
  for (const [task, position] of [["t1", "2"], ["t1b", ["2"]]] as const) {
    const one = ask(task, position)
    assert.equal(one.state, "approved", task)
    assert.equal(one.policy?.mode, "auto", task)
  }
  for (const [task, position] of [["t2", ["1", "2"]], ["t3", "*"]] as const) {
    const broad = ask(task, position)
    assert.equal(broad.state, "requested", task)
    assert.equal(broad.policy?.mode, "ask", task)
  }
})

test("starter rules on the UniFi services allow asking for the views only; moves and restarts stay Never", async () => {
  const c = new Controller(new Store(":memory:"), new Lab(), () => 1000, true)
  const agents = c.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const [main] = agents.sync(agents.gateway(token)!, { agents: ["main"] }).map(a => agents.agent(a.enrollment)!)
  const network = await c.vault!.add({ service: "network", host: "192.168.1.1", port: 443, fields: { site: SITE }, key: KEYS.network })
  const protect = await c.vault!.add({ service: "camera", host: "192.168.1.1", port: 443, key: KEYS.protect })
  for (const item of [network, protect])
    assert.deepEqual(c.starterRules({ agent: main.id, resource: item.id }).map(r => [r!.operation, r!.mode]), [["view", "ask"]])
})

test("rules for operations a service file no longer has are cleared at startup, with an audit line", async () => {
  const store = new Store(":memory:")
  const c = new Controller(store, new Lab(), () => 1000, true)
  const agents = c.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const [main] = agents.sync(agents.gateway(token)!, { agents: ["main"] }).map(a => agents.agent(a.enrollment)!)
  const network = await c.vault!.add({ service: "network", host: "192.168.1.1", port: 443, fields: { site: SITE }, key: KEYS.network })
  c.starterRules({ agent: main.id, resource: network.id })
  // A rule saved under an earlier file's operation name.
  const old = { ...agents.rules()[0], operation: "clients" }
  store.db.prepare("INSERT INTO rules VALUES (?, ?, ?, ?)").run(old.agent, old.resource, old.operation, JSON.stringify(old))
  await c.recover()
  assert.deepEqual(agents.rules().map(r => r.operation), ["view"])
  assert.ok(agents.history().some(e => e.action === "rule_cleared" && e.detail?.operation === "clients"))
})

test("a check runs the key check and every list in one sandbox and names each step", async () => {
  const store = new Store(":memory:")
  const runtime = new Lab()
  const seen: string[] = []
  const names = new Set<string>()
  Object.assign(runtime, {
    async check(_b: Binding, name: string, lists: { key: string, route: { path: string } }[], step: (s: string) => void) {
      names.add(name)
      const found: Record<string, unknown> = {}
      for (const s of ["start", "attach", "wait", "request"]) step(s)  // a runtime may skip steps
      for (const l of lists) { step(`list:${l.key}`); found[l.key] = (await runtime.choices(_b, name, l.route)).options }
      step("remove")
      return { result: "ok", lists: found }
    },
  })
  const c = new Controller(store, runtime, () => 1000, true)
  const vault = c.vault!
  const network = await vault.add({ service: "network", host: "192.168.1.1", port: 443, fields: { site: SITE }, key: KEYS.network })
  const record = vault.steps.set.bind(vault.steps)
  vault.steps.set = (id, s) => { seen.push(`${s.n}/${s.of} ${s.text}`); return record(id, s) }
  vault.test(network.id, {})
  await vault.job
  assert.equal(names.size, 1)
  assert.deepEqual(seen, ["1/7 Starting an OpenShell sandbox", "2/7 Attaching the key as an OpenShell provider",
    "4/7 Waiting for OpenShell to bind the key", "5/7 Testing the key with UniFi Network",
    "6/7 Reading the UniFi Network device list", "7/7 Removing the OpenShell sandbox"])
  const item = vault.view().items.find((i: { id: string }) => i.id === network.id)!
  assert.equal(item.step, null)
  assert.deepEqual(item.lists!.device.options, [{ id: DEVICE, label: "Office switch" }])
})
