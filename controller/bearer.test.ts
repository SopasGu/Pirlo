import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { after, test } from "node:test"
import { parse, stringify } from "yaml"
import type { Runtime } from "./controller.ts"
import type { Grant } from "./store.ts"

// Services that take `Authorization: Bearer <token>`: the loader, imports, MCP, the Vault, the programs
// that send the key and what agents are told. API keys in X-API-Key must stay exactly as they were.
process.env.PIRLO_CATALOG_ONLY = "1"
process.env.PIRLO_PAIRED = "1"
delete process.env.PIRLO_SERVICE
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")
const { Registry } = await import("./registry.ts")
const { digest, ServiceDef, services } = await import("./catalog.ts")
const { BEARER, loadService, authPrefix } = await import("./service.ts")
const { plan, preview, Refused, WAYS } = await import("./openapi.ts")
const { choicesProgram, probeProgram } = await import("./openshell.ts")
const { mcpProgram } = await import("./mcp.ts")
const { KEY_BODY_LIMIT } = await import("./http.ts")
const { KEY_LIMIT, TOKEN_LIMIT } = await import("./vault.ts")

const at = (path: string) => fileURLToPath(new URL("../" + path, import.meta.url))
const read = (path: string) => readFileSync(at(path), "utf8")
const work = mkdtempSync(join(tmpdir(), "pirlo-bearer-"))
after(() => rmSync(work, { recursive: true, force: true }))
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status
const refused = (code: string) => (err: unknown) => err instanceof Refused && err.code === code
const TOKEN = ["synthetic", "bearer", "value"].join("-")
const LONG = "a.b-c_d~e+f/g=".repeat(400).slice(0, TOKEN_LIMIT)

const file = (credential: string, more = "") => `service:
  title: Notes
  description: A notes service for tests.
  profile: notes-profile
  provider: notes
  credential: ${credential}
  endpoint: { host: api.example.com, port: 443 }
  sandbox: { image: "python:3.12-slim@sha256:${"a".repeat(64)}", binary: /usr/bin/python3 }
${more}operations:
  read:
    title: Read notes
    description: List notes.
    max_seconds: 60
    allow: [GET /notes]
`

test("a service file names the bearer scheme, only with the Authorization header", () => {
  const service = loadService(file("{ variable: NOTES_TOKEN, header: Authorization, scheme: bearer }"))
  assert.deepEqual([service.header, service.scheme, authPrefix(service.scheme)], ["Authorization", "bearer", "Bearer "])
  // Without a scheme the key is still the whole header value, as before.
  const bare = loadService(file("{ variable: NOTES_TOKEN, header: Authorization }"))
  assert.ok(!("scheme" in bare))
  assert.equal(authPrefix(bare.scheme), "")
  for (const wrong of ["header: X-API-Key, scheme: bearer", "header: authorization, scheme: bearer",
    "header: Authorization, scheme: basic", "header: Authorization, scheme: Bearer", "header: Authorization, scheme: null"])
    assert.throws(() => loadService(file(`{ variable: NOTES_TOKEN, ${wrong} }`)), /service\.credential\.scheme/, wrong)
  assert.throws(() => loadService(file("{ variable: NOTES_TOKEN, header: Authorization, prefix: Bearer }")), /credential\.prefix is not a known field/)
  // The trusted bearer profile holds one variable for one header: anything else would send no usable key.
  const trusted = (credential: string) => loadService(file(credential).replace("notes-profile", BEARER.profile))
  assert.equal(trusted("{ variable: PIRLO_BEARER_TOKEN, header: Authorization, scheme: bearer }").scheme, "bearer")
  assert.throws(() => trusted("{ variable: PIRLO_BEARER_TOKEN, header: Authorization }"), /service\.credential must be/)
  assert.throws(() => trusted("{ variable: OTHER_TOKEN, header: Authorization, scheme: bearer }"), /service\.credential must be/)
})

test("the bearer profile file is what the loader, imports and MCP services name", () => {
  const p = parse(read(WAYS.bearer.profileFile))
  assert.equal(p.id, BEARER.profile)
  assert.deepEqual(p.credentials, [{ name: "token", env_vars: [BEARER.variable], required: true, auth_style: "bearer",
    header_name: BEARER.header }])
})

const spec = read("tests/console/openapi.yaml")
const inventory = { spec, title: "Inventory", base: "https://inventory.example.com/api",
  operations: ["GET /v1/items", "GET /v1/items/{itemId}"], test: "GET /v1/info", seconds: 120 }
// One operation per kind of security, so each way of sending a key shows what it opens.
const kinds = stringify({ openapi: "3.1.0", servers: [{ url: "https://notes.example.com" }],
  components: { securitySchemes: { key: { type: "apiKey", in: "header", name: "X-API-Key" }, token: { type: "http", scheme: "Bearer" },
    basic: { type: "http", scheme: "basic" }, named: { type: "apiKey", in: "header", name: "Authorization" }, oauth: { type: "oauth2", flows: {} } } },
  security: [{ token: [] }],
  paths: { "/token": { get: { parameters: [{ name: "Authorization", in: "header" }] } }, "/key": { get: { security: [{ key: [] }] } },
    "/either": { get: { security: [{ key: [] }, { token: [] }] } }, "/both": { get: { security: [{ key: [], token: [] }] } },
    "/basic": { get: { security: [{ basic: [] }] } }, "/named": { get: { security: [{ named: [] }] } },
    "/oauth": { get: { security: [{ oauth: [] }] } }, "/open": { get: { security: [] } } } })
const chosen = (extra: Record<string, unknown> = {}) => ({ spec: kinds, title: "Notes", base: "https://notes.example.com",
  operations: ["GET /token"], test: "GET /token", seconds: 60, auth: "bearer", ...extra })

test("an X-API-Key import generates the same file, byte for byte, as before bearer tokens", () => {
  // Written by the importer as it was before this change.
  const before = read("controller/testdata/import-api-key.yaml")
  for (const selection of [inventory, { ...inventory, auth: "api_key" }]) {
    const result = plan(selection)
    assert.equal(result.source, before)
    assert.equal(result.id, "api-481f6d6a")
    assert.equal(result.revision, "52321cbc7a43ea0e89c95bfb2ed786e259c879e7599dfd61be4bbd3a90bc0cd9")
    assert.ok(!("scheme" in result.service))
  }
})

test("the owner chooses how the key is sent; the description only shows what each way opens", () => {
  const opens = (auth?: string) => preview(kinds, auth).candidates.filter(c => !c.blocked).map(c => c.path)
  assert.deepEqual(opens("bearer"), ["/either", "/open", "/token"])
  assert.deepEqual(opens("api_key"), ["/either", "/key", "/open"])
  const blocked = Object.fromEntries(preview(kinds, "bearer").candidates.filter(c => c.blocked).map(c => [c.path, c.notes[0].names]))
  assert.deepEqual(blocked, { "/basic": ["http_basic"], "/both": ["api_key", "combined", "supported"], "/key": ["api_key"],
    "/named": ["apikey_other_header"], "/oauth": ["oauth2"] })
  // The key's own header is not also offered as a pass-through header.
  assert.deepEqual(preview(kinds, "bearer").candidates.find(c => c.path === "/token")!.notes, [])
  // A starting point only: an API key when the description lists one, a bearer token when it lists only that.
  assert.deepEqual(preview(kinds).auth, { use: "api_key", supported: true, header: "X-API-Key" })
  const only = kinds.replace("X-API-Key", "X-Other")
  assert.deepEqual(preview(only).auth, { use: "bearer", supported: true, header: "Authorization" })
  assert.deepEqual(preview(only, "api_key").auth, { use: "api_key", supported: false, header: "X-API-Key" })
  // Without the owner's choice a review never takes the description's suggestion.
  assert.throws(() => plan(chosen({ spec: only, auth: undefined })), refused("selection"))
  for (const auth of ["basic", "Bearer", "constructor", null, 1, {}]) {
    assert.throws(() => plan(chosen({ auth })), refused("selection"))
    assert.throws(() => preview(kinds, auth), refused("selection"))
  }
  assert.throws(() => plan(chosen({ operations: ["GET /key"] })), refused("selection"))
})

test("a bearer import is an ordinary service file with the trusted bearer profile", () => {
  const { source, service, view, id } = plan(chosen())
  assert.deepEqual([service.profile, service.variable, service.header, service.scheme],
    [BEARER.profile, BEARER.variable, "Authorization", "bearer"])
  assert.deepEqual(parse(source).service.credential, { variable: BEARER.variable, header: "Authorization", scheme: "bearer" })
  assert.deepEqual([view.auth, view.header, view.profile], ["bearer", "Authorization", BEARER.profile])
  assert.deepEqual(service.vault!.hosts, ["notes.example.com"])
  // The same choices for the other kind of key are another service.
  const open = { operations: ["GET /open"], test: "GET /open" }
  assert.notEqual(plan(chosen(open)).id, plan(chosen({ ...open, auth: "api_key" })).id)
  // A description cannot rename the profile, header, variable or destination.
  const hostile = { ...parse(kinds), "x-pirlo-auth": "bearer", service: { profile: "pirlo-protect" } }
  hostile.components.securitySchemes.token = { type: "http", scheme: "bearer", name: "X-Evil", in: "query", bearerFormat: "X-Evil",
    "x-pirlo-header": "X-Evil" }
  const result = plan(chosen({ spec: stringify(hostile) }))
  assert.ok(!/evil|pirlo-protect/i.test(result.source))
  assert.deepEqual([result.service.header, result.service.profile, result.service.vault!.hosts],
    ["Authorization", BEARER.profile, ["notes.example.com"]])
  assert.notEqual(result.id, id)
})

// The MCP generator, with and without the bearer choice.
function importMcp(extra: Record<string, unknown> = {}) {
  const selection = join(work, "selection.json")
  writeFileSync(selection, JSON.stringify({ ...JSON.parse(read("tests/mcp/selection.json")), ...extra }))
  return spawnSync("python3", [at("controller/import-mcp.py"), at("tests/mcp/list.json"), selection], { encoding: "utf8" })
}

test("an MCP service takes a bearer token, and one without keeps its file unchanged", () => {
  assert.equal(importMcp().stdout, read("tests/mcp/service.json"))
  assert.equal(importMcp({ auth: "api_key" }).stdout, read("tests/mcp/service.json"))
  const service = loadService(importMcp({ auth: "bearer" }).stdout)
  assert.deepEqual([service.profile, service.variable, service.header, service.scheme],
    [BEARER.profile, BEARER.variable, "Authorization", "bearer"])
  assert.deepEqual({ ...service.operations }, { ...loadService(read("tests/mcp/service.json")).operations })
  for (const auth of ["basic", "Bearer", null, ["bearer"]]) {
    const result = importMcp({ auth })
    assert.notEqual(result.status, 0)
    assert.equal(result.stdout, "")
  }
  // Only the two trusted profiles, each with its own credential.
  const source = importMcp({ auth: "bearer" }).stdout
  for (const [from, to] of [["pirlo-bearer", "pirlo-mcp"], ["pirlo-bearer", "other"], ["PIRLO_BEARER_TOKEN", "PIRLO_MCP_KEY"]])
    assert.throws(() => loadService(source.replace(from, to)), /protocol|service\.credential/, to)
  assert.throws(() => loadService(read("tests/mcp/service.json").replace("pirlo-mcp", "pirlo-bearer")), /service\.credential/)
})

// Pirlo's own programs, run with a stand-in connection that prints each request's headers.
const FAKE = `
import http.client, io, json
class Reply:
    status = 200
    headers = http.client.HTTPMessage()
    def read(self, *a): return b'[{"id": "a", "name": "One"}]'
class Fake:
    def __init__(self, *a, **k): pass
    def request(self, method, path, body=None, headers={}): print("SENT", json.dumps([method, path, headers]))
    def getresponse(self): return Reply()
    def close(self): pass
http.client.HTTPSConnection = Fake
`
function sent(program: string, args: string[], env: Record<string, string>) {
  const out = spawnSync("python3", ["-c", FAKE + program, ...args], { encoding: "utf8", env: { PATH: process.env.PATH!, ...env } }).stdout
  const [method, path, headers] = JSON.parse(out.split("\n").find(l => l.startsWith("SENT "))!.slice(5))
  return { method, path, headers }
}

test("the key test, the pick-list read and the MCP client send Bearer and the placeholder, or the key alone", () => {
  const ref = "openshell:resolve:env:v1_" + "PLACEHOLDER"
  for (const [header, scheme, value] of [["Authorization", "bearer", "Bearer " + ref], ["X-API-Key", undefined, ref],
    ["Authorization", undefined, ref]] as const) {
    const expected = { "User-Agent": "Pirlo", [header]: value }
    assert.deepEqual(sent(probeProgram, ["h", "443", "GET", "/me", header, "KEY", authPrefix(scheme)], { KEY: ref }),
      { method: "GET", path: "/me", headers: expected })
    assert.deepEqual(sent(choicesProgram, ["h", "443", "/list", header, "KEY", authPrefix(scheme), "", "id", "name"], { KEY: ref }),
      { method: "GET", path: "/list", headers: expected })
    const { headers } = sent(mcpProgram({ host: "h", port: 443, path: "/mcp", header, scheme, variable: "KEY" }, []), [], { KEY: ref })
    assert.equal(headers[header], value)
    assert.equal(Object.values(headers).filter(v => String(v).includes(ref)).length, 1)
  }
})

class Lab implements Runtime {
  providers = new Map<string, { version: number, type: string, variable: string, key: string }>()
  live = new Map<string, string>()
  ran: string[] = []
  async inventory() { return new Map(this.live) }
  async execute(_g: Grant, code: string) {
    this.ran.push(code)
    return { exit: 0, output: "", truncated: false }
  }
  async provision(g: Grant) {
    this.live.set(g.sandbox, "runtime-1")
    return "runtime-1"
  }
  async verify() {}
  async remove(name: string) { this.live.delete(name) }
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: "id-" + provider, type: p.type, keys: [p.variable], version: p.version }
  }
  async storeCredential(provider: string, key: string, _update: boolean, type: string, variable: string) {
    this.providers.set(provider, { version: (this.providers.get(provider)?.version ?? 0) + 1, type, variable, key })
  }
  async deleteCredential(provider: string) { this.providers.delete(provider) }
  async probe() { return "ok" }
}

function fixture() {
  services.splice(0)
  const store = new Store(":memory:")
  const registry = new Registry(store, () => 1000).load()
  const lab = new Lab()
  const controller = new Controller(store, lab, () => 1000, true)
  registry.attach(controller)
  const agents = controller.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const [agent] = agents.sync(agents.gateway(token)!, { agents: ["helper"] }).map(a => agents.agent(a.enrollment)!)
  return { store, registry, controller, agent, lab }
}

test("the catalog names both import profiles, and a bearer import is stored with its own", async () => {
  const { registry, controller, lab, store, agent } = fixture()
  assert.deepEqual(registry.view().importProfiles, [
    { auth: "api_key", id: "pirlo-openapi", header: "X-API-Key", variable: "OPENAPI_API_KEY", file: "services/openapi/profile.yaml" },
    { auth: "bearer", id: "pirlo-bearer", header: "Authorization", variable: "PIRLO_BEARER_TOKEN", file: "services/bearer/profile.yaml",
      scheme: "bearer" }])
  assert.equal((registry.preview({ spec: kinds, auth: "bearer" }) as { auth: { use: string } }).auth.use, "bearer")
  const review = registry.review(chosen()) as { revision: string, id: string }
  // The confirmed revision covers how the key is sent.
  assert.throws(() => registry.register({ selection: chosen({ operations: ["GET /open"], test: "GET /open", auth: "api_key" }),
    revision: review.revision, confirm: true }), rejected(409))
  registry.register({ selection: chosen(), revision: review.revision, confirm: true })
  assert.equal(registry.view().registered[0].profile, "pirlo-bearer")

  const vault = controller.vault!
  const adapter = vault.view().adapters[0]
  assert.deepEqual([adapter.scheme, adapter.keyLimit], ["bearer", TOKEN_LIMIT])
  const at = { service: review.id, host: "notes.example.com", port: 443, fields: {} }
  // The owner pastes the token alone. A pasted header value is refused, not stored.
  for (const key of ["Bearer " + TOKEN, "bearer " + TOKEN, TOKEN + "\n", "short", LONG + "x"])
    await assert.rejects(vault.add({ ...at, key }), rejected(400))
  assert.equal(lab.providers.size, 0)
  const item = await vault.add({ ...at, key: LONG })
  assert.deepEqual(lab.providers.get(item.provider), { version: 1, type: "pirlo-bearer", variable: "PIRLO_BEARER_TOKEN", key: LONG })
  await vault.rotate(item.id, { key: TOKEN })
  assert.equal(lab.providers.get(item.provider)!.key, TOKEN)
  await assert.rejects(vault.rotate(item.id, { key: "Bearer " + TOKEN }), rejected(400))

  // What the agent and the owner read about the grant: the scheme, never the token.
  const service = services.find(s => s.id === review.id)!
  assert.deepEqual(service.info(vault.binding(item.id)), { title: "Notes", url: "https://notes.example.com:443",
    header: "Authorization", scheme: "bearer", reference: "PIRLO_BEARER_TOKEN" })
  controller.setRule({ agent: agent.id, resource: item.id, operation: "get_token", mode: "ask", seconds: 60, revision: "" })
  const grant = controller.request({ resource: item.id, operation: "get_token", agent: agent.name, task: digest(["t"]),
    purpose: "Read", seconds: 30 }, "gw/x", agent)
  assert.deepEqual([grant.scope.header, grant.scope.scheme, grant.scope.variable, grant.scope.profile],
    ["Authorization", "bearer", "PIRLO_BEARER_TOKEN", "pirlo-bearer"])
  // Every table Pirlo keeps, and what its API returns.
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map(t => String(t.name))
  assert.ok(tables.length > 4)
  const saved = JSON.stringify([vault.view(), registry.view(), grant,
    ...tables.map(t => store.db.prepare(`SELECT * FROM "${t}"`).all())])
  assert.ok(!saved.includes(TOKEN) && !saved.includes(LONG))
})

test("an API key keeps its limit, its scope and its description to agents", async () => {
  const { registry, controller } = fixture()
  const review = registry.review(inventory) as { revision: string, id: string }
  registry.register({ selection: inventory, revision: review.revision, confirm: true })
  assert.equal(registry.view().registered[0].profile, "pirlo-openapi")
  const vault = controller.vault!
  const at = { service: review.id, host: "inventory.example.com", port: 443,
    fields: { item_id: "88f7af54-98f8-306a-a1c7-c9349722b1f6" } }
  await assert.rejects(vault.add({ ...at, key: "k".repeat(KEY_LIMIT + 1) }), rejected(400))
  const item = await vault.add({ ...at, key: "k".repeat(KEY_LIMIT) })
  const adapter = vault.view().adapters[0]
  assert.deepEqual([adapter.keyLimit, "scheme" in adapter], [KEY_LIMIT, false])
  const service = services.find(s => s.id === review.id)!
  const binding = vault.binding(item.id)
  assert.ok(!("scheme" in service.info(binding)) && !("scheme" in service.scope("get_v1_items", binding)))
})

test("the desktop key page takes a bearer token up to its own limit, and says which it wants", async () => {
  const { registry, controller, lab } = fixture()
  const review = registry.review(chosen()) as { revision: string, id: string }
  registry.register({ selection: chosen(), revision: review.revision, confirm: true })
  const vault = controller.vault!
  vault.openDrop({ service: review.id, host: "notes.example.com", port: 443 })
  assert.deepEqual(vault.dropView().waiting, { title: "Notes", host: "notes.example.com", expires: 301_000, keyLimit: TOKEN_LIMIT, scheme: "bearer" })
  // A refused paste leaves the hand-off open.
  await assert.rejects(vault.dropKey({ key: "Bearer " + TOKEN }), rejected(400))
  assert.deepEqual(await vault.dropKey({ key: LONG }), { saved: true })
  assert.equal([...lab.providers.values()][0].key, LONG)
  // The longest token fits its request even when every character needs an escape.
  const fields = Object.fromEntries(Array.from({ length: 8 }, (_, i) => ["f".repeat(31) + i, "x".repeat(64)]))
  assert.ok(JSON.stringify({ service: "s".repeat(63), host: "h".repeat(253), port: 65535, fields, pin: "a".repeat(64),
    key: '"'.repeat(TOKEN_LIMIT) }).length <= KEY_BODY_LIMIT)
})

test("an approved MCP call runs Pirlo's client with the bearer scheme, never the agent's own header", async () => {
  const { controller, agent, lab } = fixture()
  const def = new ServiceDef(loadService(importMcp({ auth: "bearer" }).stdout))
  services.push(def)
  const vault = controller.enableVault()
  if (!vault.adapters.includes(def)) vault.adapters.push(def)
  const item = await vault.add({ service: def.id, host: "host.openshell.internal", port: 18773, fields: {}, key: TOKEN })
  const [operation] = Object.keys(def.operations)
  controller.setRule({ agent: agent.id, resource: item.id, operation, mode: "auto", seconds: 60, hours: 1, revision: "" })
  const grant = controller.request({ resource: item.id, operation, agent: agent.name, task: digest(["m"]), purpose: "Move", seconds: 30 }, "gw/x", agent)
  for (let i = 0; i < 100 && controller.store.get(grant.id).state !== "active"; i++) await new Promise(r => setTimeout(r, 5))
  await assert.rejects(controller.execute(grant.id, "gw/x", { code: "print(1)" }), rejected(400))
  await controller.execute(grant.id, "gw/x", { arguments: { camera: "front_door", preset: 1 } })
  const config = JSON.parse(Buffer.from(/run\('([^']+)'\)$/.exec(lab.ran[0])![1], "base64").toString())
  assert.deepEqual([config.header, config.scheme, config.variable], ["Authorization", "bearer", "PIRLO_BEARER_TOKEN"])
  assert.ok(!lab.ran[0].includes(TOKEN))
  controller.close(grant.id, "released")
})
