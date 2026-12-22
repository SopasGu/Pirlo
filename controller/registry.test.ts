import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL, fileURLToPath } from "node:url"
import { after, test } from "node:test"
import { stringify } from "yaml"
import type { Runtime } from "./controller.ts"
import type { Grant } from "./store.ts"

// The controller starts with only the fixed lab service, so it has no Vault until the owner
// registers a service from the catalog. node --test runs each file in its own process.
process.env.PIRLO_SERVICE = fileURLToPath(new URL("../services/protect-mock/operations.yaml", import.meta.url))
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")
const { Registry } = await import("./registry.ts")
const { services, digest } = await import("./catalog.ts")

const KEY = ["synthetic", "catalog", "value"].join("-")
const SITE = "88f7af54-98f8-306a-a1c7-c9349722b1f6"
const work = mkdtempSync(join(tmpdir(), "pirlo-registry-"))
after(() => rmSync(work, { recursive: true, force: true }))
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

class Lab implements Runtime {
  providers = new Map<string, { version: number, type: string, variable: string }>()
  async inventory() { return new Map<string, string>() }
  async execute() { return { exit: 0, output: "", truncated: false } }
  async provision(_g: Grant) { return "runtime-1" }
  async verify() {}
  async remove() {}
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: "id-" + provider, type: p.type, keys: [p.variable], version: p.version }
  }
  async storeCredential(provider: string, _key: string, _update: boolean, profile: string, variable: string) {
    this.providers.set(provider, { version: 1, type: profile, variable })
  }
  async deleteCredential(provider: string) { this.providers.delete(provider) }
  async probe() { return "ok" }
}

const description = stringify({
  openapi: "3.0.3",
  info: { title: "Synthetic devices", description: "Prose the import ignores." },
  servers: [{ url: "https://devices.example.test/api" }],
  security: [{ key: [] }],
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-API-Key" } } },
  paths: {
    "/ping": { get: {} },
    "/sites/{site}/devices": { get: { parameters: [{ name: "site", in: "path", required: true,
      schema: { type: "string", format: "uuid" } }] } },
    "/sites/{site}/reboot": { post: { parameters: [{ name: "site", in: "path", required: true,
      schema: { type: "string", format: "uuid" } }] } },
  },
})
const selection = (extra: Record<string, unknown> = {}) => ({ spec: description, title: "Devices",
  base: "https://devices.example.test/api", operations: ["GET /sites/{site}/devices"], test: "GET /ping", seconds: 60, ...extra })

function fixture(path = ":memory:", root?: URL) {
  const store = new Store(path)
  const registry = new Registry(store, () => 1000, false, root).load()
  const controller = new Controller(store, new Lab(), () => 1000, true)
  registry.attach(controller)
  const agents = controller.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const [agent] = agents.sync(agents.gateway(token)!, { agents: ["helper"] }).map(a => agents.agent(a.enrollment)!)
  return { store, registry, controller, agent }
}

// Each test starts from the configured services only, as a fresh process would.
function reset() {
  services.splice(1)
}

test("the native catalog lists Protect, Network and website logins, and adding one needs the revision the owner saw", async () => {
  reset()
  const { registry, controller, agent } = fixture()
  // These checks are about rules; first-time asks have their own test.
  controller.agents!.setFirstAsk({ on: false })
  assert.equal(controller.vault, undefined, "a fixed lab service has no Vault")
  const view = registry.view()
  assert.deepEqual(view.natives.map(n => [n.entry, n.id, n.state, n.profile.id]),
    // The lab's simulated camera already uses the provider name "camera", so native Protect cannot be added here.
    [["protect", "camera", "in_use", "pirlo-protect"], ["network", "network", "available", "pirlo-network"],
      ["web", "web", "available", "pirlo-web-login"]])
  assert.throws(() => registry.native({ entry: "protect", revision: view.natives[0].revision }), rejected(409))
  const network = view.natives[1]
  // The owner sees every operation, with its exact routes, before adding the service.
  assert.deepEqual(network.operations.map(o => o.id ?? o.title), ["view", "restart", "power_cycle"])
  assert.throws(() => registry.native({ entry: "network", revision: "0".repeat(64) }), rejected(409))
  assert.throws(() => registry.native({ entry: "github", revision: network.revision }), rejected(404))
  assert.throws(() => registry.native({ entry: "network", revision: network.revision, extra: 1 }), rejected(400))
  assert.deepEqual(registry.native({ entry: "network", revision: network.revision }), { registered: "network", title: "UniFi Network" })
  assert.throws(() => registry.native({ entry: "network", revision: network.revision }), rejected(409))
  assert.equal(registry.view().natives[1].state, "registered")

  // Registered, the service is a Vault adapter. A key can be added; nothing is granted.
  const item = await controller.vault!.add({ service: "network", host: "192.168.1.1", port: 443, fields: { site: SITE }, key: KEY })
  assert.equal(controller.agents!.rules().length, 0)
  assert.throws(() => controller.request({ resource: item.id, operation: "view", agent: agent.name, task: "t1",
    purpose: "List clients", seconds: 30 }, "gw/x", agent), rejected(403))
  assert.ok(controller.resources().some(r => r.resource === item.id))
  assert.deepEqual(registry.history().map(h => [h.service, h.action, h.kind]), [["network", "registered", "native"]])
})

test("an import registers only the exact revision the owner confirmed, with no rule for any agent", async () => {
  reset()
  const { registry, controller, agent } = fixture()
  // These checks are about rules; first-time asks have their own test.
  controller.agents!.setFirstAsk({ on: false })
  const preview = registry.preview({ spec: description }) as { counts: { importable: number } }
  assert.equal(preview.counts.importable, 3)
  assert.deepEqual(registry.preview({ spec: "swagger: '2.0'\npaths: {}\n" }), { refused: "swagger2" })
  const review = registry.review(selection()) as { revision: string, id: string, warnings: string[] }
  assert.deepEqual(registry.review(selection({ base: "http://devices.example.test" })), { refused: "destination_https" })
  assert.throws(() => registry.register({ selection: selection(), revision: review.revision }), rejected(400))
  assert.throws(() => registry.register({ selection: selection(), revision: review.revision, confirm: "yes" }), rejected(400))
  // Anything that changed since the review needs a new review: here, one more operation.
  assert.throws(() => registry.register({ selection: selection({ operations: ["GET /sites/{site}/devices",
    "POST /sites/{site}/reboot"] }), revision: review.revision, confirm: true }), rejected(409))
  assert.throws(() => registry.register({ selection: selection({ base: "https://8.8.8.8" }), revision: review.revision,
    confirm: true }), rejected(400))
  assert.deepEqual(registry.register({ selection: selection(), revision: review.revision, confirm: true }),
    { registered: review.id, title: "Devices" })
  assert.throws(() => registry.register({ selection: selection(), revision: review.revision, confirm: true }), rejected(409))

  const vault = controller.vault!
  const adapter = vault.view().adapters.find(a => a.service === review.id)!
  assert.deepEqual([adapter.hosts, adapter.ports, adapter.test], [["devices.example.test"], [443],
    { method: "GET", path: "/api/ping" }])
  await assert.rejects(vault.add({ service: review.id, host: "other.example.test", port: 443, fields: { site: SITE }, key: KEY }),
    rejected(400))
  const item = await vault.add({ service: review.id, host: "devices.example.test", port: 443, fields: { site: SITE }, key: KEY })
  // The key went to OpenShell under the trusted import profile, never a profile from the description.
  const lab = controller.runtime as Lab
  assert.deepEqual(lab.providers.get(item.provider), { version: 1, type: "pirlo-openapi", variable: "OPENAPI_API_KEY" })
  assert.equal(controller.agents!.rules().length, 0)
  assert.throws(() => controller.request({ resource: item.id, operation: "get_sites_site_devices", agent: agent.name,
    task: "t1", purpose: "List devices", seconds: 30 }, "gw/x", agent), rejected(403))

  // With a rule the owner sets, the grant's policy is the exact route, destination and trusted binary.
  controller.setRule({ agent: agent.id, resource: item.id, operation: "get_sites_site_devices", mode: "ask", seconds: 60, revision: "" })
  const grant = controller.request({ resource: item.id, operation: "get_sites_site_devices", agent: agent.name,
    task: digest(["t2"]), purpose: "List devices", seconds: 30 }, "gw/x", agent)
  const [policy] = Object.values(grant.scope.policy.network_policies)
  assert.deepEqual(policy, { binaries: [{ path: "/usr/local/bin/python3.12" }], endpoints: [{ host: "devices.example.test",
    port: 443, protocol: "rest", enforcement: "enforce", rules: [{ allow: { method: "GET", path: `/api/sites/${SITE}/devices` } }],
    credential_binding: { provider: item.provider } }] })
  assert.equal(grant.state, "requested")
})

test("removal waits until the service has no keys, and configured services cannot be removed", async () => {
  reset()
  const { registry, controller } = fixture()
  registry.native({ entry: "network", revision: registry.view().natives[1].revision })
  const item = await controller.vault!.add({ service: "network", host: "192.168.1.1", port: 443,
    fields: { site: SITE }, key: KEY })
  assert.throws(() => registry.remove("network", {}), rejected(409))
  assert.equal(registry.view().registered[0].keys, 1)
  await controller.vault!.remove(item.id, {})
  assert.deepEqual(registry.remove("network", {}), { removed: "network" })
  assert.ok(!services.some(s => s.id === "network"))
  assert.ok(!controller.vault!.adapters.some(s => s.id === "network"))
  assert.throws(() => registry.remove("network", {}), rejected(404))
  // The service configured at startup is not a registration.
  assert.throws(() => registry.remove("camera", {}), rejected(404))
  assert.equal(registry.view().natives[1].state, "available")
  assert.deepEqual(registry.history().map(h => h.action), ["registered", "removed"])
  // The history keeps naming the service after it is gone.
  assert.deepEqual(registry.history().map(h => h.title), ["UniFi Network", "UniFi Network"])
  assert.throws(() => registry.store.db.exec("DELETE FROM registry_activity"), /append only/)
})

test("a catalog history from before titles were recorded gains the column and keeps its rows", () => {
  const file = join(work, "old-history.db")
  const old = new Store(file)
  old.db.exec(`CREATE TABLE registry_activity (
    seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, service TEXT NOT NULL, action TEXT NOT NULL, kind TEXT NOT NULL)`)
  old.db.prepare("INSERT INTO registry_activity VALUES (NULL, 1, 'network', 'registered', 'native')").run()
  old.db.close()
  const registry = new Registry(new Store(file), () => 2)
  assert.deepEqual(registry.history().map(h => [h.service, h.title]), [["network", null]])
  assert.throws(() => registry.store.db.exec("UPDATE registry_activity SET title = 'x'"), /append only/)
})

test("registrations survive a restart from their saved text, and a changed shipped file is offered, never applied", () => {
  reset()
  // A private copy of the native service files, so the test can change one.
  const root = join(work, "root")
  cpSync(fileURLToPath(new URL("../services", import.meta.url)), join(root, "services"), { recursive: true })
  const rootUrl = pathToFileURL(root + "/")
  const db = join(work, "restart.db")
  const first = fixture(db, rootUrl)
  first.registry.native({ entry: "network", revision: first.registry.view().natives[1].revision })
  const review = first.registry.review(selection()) as { revision: string, id: string }
  first.registry.register({ selection: selection(), revision: review.revision, confirm: true })
  const before = services.find(s => s.id === "network")!.operations
  first.store.db.close()

  // The shipped Network file gains a write operation after registration.
  writeFileSync(join(root, "services/network/operations.yaml"), `${
    readFileSync(new URL("../services/network/operations.yaml", import.meta.url), "utf8")}
  reboot_console:
    title: Restart the console
    description: Restart it.
    allow:
      - POST /proxy/network/integration/v1/sites/{site}/restart
    max_seconds: 60
`)
  reset()
  const second = fixture(db, rootUrl)
  assert.deepEqual(services.map(s => s.id), ["camera", "network", review.id])
  assert.deepEqual(Object.keys(services.find(s => s.id === "network")!.operations), Object.keys(before))
  assert.ok(second.controller.vault, "the Vault starts with the registered services")
  const native = second.registry.view().natives[1]
  assert.equal(native.state, "registered")
  assert.equal(native.update, true)
  second.store.db.close()

  // A saved service that no longer loads stops startup instead of disappearing.
  reset()
  const third = new Store(join(work, "broken.db"))
  third.db.exec("CREATE TABLE registry (id TEXT PRIMARY KEY, record TEXT NOT NULL)")
  third.db.prepare("INSERT INTO registry VALUES (?, ?)").run("api-00000000", JSON.stringify({ id: "api-00000000",
    kind: "openapi", source: "service: {}\n" }))
  assert.throws(() => new Registry(third, () => 1).load())
  // And legacy worker tokens refuse a database that has registrations.
  assert.throws(() => new Registry(third, () => 1, true).load(), /Legacy worker tokens/)
  third.db.close()
})

test("legacy worker tokens keep the catalog closed", () => {
  reset()
  const store = new Store(":memory:")
  const registry = new Registry(store, () => 1, true).load()
  registry.attach(new Controller(store, new Lab(), () => 1))
  assert.throws(() => registry.native({ entry: "network", revision: registry.view().natives[1].revision }), rejected(409))
})

// The real server: owner-only routes, a description larger than the usual body limit, and a
// registration that is still there after a restart. OpenShell is a stub; nothing needs a sandbox.
test("over HTTP the catalog is owner-only and persists across a restart", async () => {
  reset()
  const bin = join(work, "bin")
  mkdirSync(bin, { recursive: true })
  writeFileSync(join(bin, "openshell"), `#!/bin/sh
[ "$1 $2" = "sandbox list" ] && { echo '{"sandboxes":[]}'; exit 0; }
[ "$1 $2" = "provider list" ] && { echo '{"providers":[]}'; exit 0; }
exit 1
`)
  chmodSync(join(bin, "openshell"), 0o755)
  const OWNER = randomBytes(32).toString("hex"), CLIENT = randomBytes(32).toString("hex")
  const env = { PATH: bin + ":" + process.env.PATH, HOME: work, PIRLO_DB: join(work, "http.db"), PIRLO_OWNER_TOKEN: OWNER,
    PIRLO_CLIENT_TOKEN: CLIENT, PIRLO_PAIRED: "1", PIRLO_PORT: "18798",
    PIRLO_SERVICE: fileURLToPath(new URL("../services/protect-mock/operations.yaml", import.meta.url)) }
  const call = async (path: string, token: string, body?: unknown) => {
    const res = await fetch("http://127.0.0.1:18798" + path, { method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  const start = async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./server.ts", import.meta.url))],
      { env, stdio: ["ignore", "ignore", "inherit"] })
    for (let i = 0; ; i++) {
      try {
        if ((await call("/v1/console", OWNER)).status === 200) return child
      } catch {}
      assert.ok(i < 100, "server did not start")
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  const stop = (child: ReturnType<typeof spawn>) => new Promise(resolve => { child.on("exit", resolve); child.kill() })

  let child = await start()
  try {
    assert.equal((await call("/v1/catalog", CLIENT)).status, 403)
    assert.equal((await call("/v1/catalog/openapi/preview", CLIENT, { spec: description })).status, 403)
    assert.equal((await call("/v1/catalog", "0".repeat(64))).status, 401)
    const { data: snapshot } = await call("/v1/console", OWNER)
    assert.equal(snapshot.catalog.natives.length, 3)
    assert.equal(snapshot.vault, null)
    // Padding beyond the 4 KB body limit of other routes.
    const padded = description + "\n# " + "x".repeat(20_000) + "\n"
    const preview = await call("/v1/catalog/openapi/preview", OWNER, { spec: padded })
    assert.equal(preview.status, 200)
    assert.equal(preview.data.counts.importable, 3)
    const review = await call("/v1/catalog/openapi/review", OWNER, selection({ spec: padded }))
    assert.equal(review.status, 200)
    const registered = await call("/v1/catalog/openapi/register", OWNER,
      { selection: selection({ spec: padded }), revision: review.data.revision, confirm: true })
    assert.deepEqual(registered, { status: 200, data: { registered: review.data.id, title: "Devices" } })
    assert.equal((await call("/v1/vault", OWNER)).data.adapters[0].service, review.data.id)
  } finally {
    await stop(child)
  }
  child = await start()
  try {
    const { data } = await call("/v1/console", OWNER)
    assert.deepEqual(data.catalog.registered.map((r: { id: string, kind: string }) => [r.id, r.kind]),
      [[(await call("/v1/catalog", OWNER)).data.registered[0].id, "openapi"]])
    assert.equal(data.vault.adapters.length, 1)
    assert.equal(data.agents.rules.length, 0)
    assert.equal((await call("/v1/catalog/" + data.catalog.registered[0].id + "/remove", OWNER, {})).status, 200)
    assert.equal((await call("/v1/catalog", OWNER)).data.registered.length, 0)
  } finally {
    await stop(child)
  }
})

test("catalog-only paired startup makes both native services available without a mock", async () => {
  const { execFileSync } = await import("node:child_process")
  const cwd = new URL(".", import.meta.url)
  const env = { PATH: process.env.PATH, PIRLO_CATALOG_ONLY: "1", PIRLO_PAIRED: "1" }
  const script = "import {services} from './catalog.ts';console.log(services.length)"
  const args = ["--input-type=module", "-e", script]
  assert.equal(execFileSync(process.execPath, args, { cwd, env }).toString().trim(), "0")
  assert.throws(() => execFileSync(process.execPath, args, {
    cwd, env: { ...env, PIRLO_SERVICE: "other" }, stdio: "ignore",
  }))
})
