import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomBytes } from "node:crypto"
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Runtime, Step } from "./controller.ts"
import type { Binding } from "./catalog.ts"
import type { Grant } from "./store.ts"
import type { SigninResult } from "./web.ts"

process.env.PIRLO_CATALOG_ONLY = "1"
process.env.PIRLO_PAIRED = "1"
delete process.env.PIRLO_SERVICE
delete process.env.PIRLO_SERVICES
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")
const { Registry } = await import("./registry.ts")
const { services, unbound } = await import("./catalog.ts")
const { matchesPolicy, providerRule } = await import("./openshell.ts")
const { SigninFailed, signinResult, webHost, webLogin, webPassword } = await import("./web.ts")
const { loadService } = await import("./service.ts")

// Built at run time, so nothing in this file looks like a credential. A quote, a space, an umlaut.
const PASSWORD = ["Syn\"thetic", "pass\\wörd", "1"].join(" ")
const NEXT = ["another", "synthetic", "one"].join(" ")
const LOGIN = { title: "Example Shop", start: "https://shop.example.test/orders", signin: "https://login.example.test/start",
  user: "reader@example.test" }
const work = mkdtempSync(join(tmpdir(), "pirlo-web-"))
after(() => rmSync(work, { recursive: true, force: true }))
const rejected = (status: number, reason?: RegExp) => (err: unknown) =>
  err instanceof Failure && err.status === status && (!reason || reason.test(err.reason ?? ""))

class Lab implements Runtime {
  live = new Map<string, string>()
  providers = new Map<string, { values: Record<string, string>, version: number }>()
  outcome: SigninResult = { result: "ok", refused: [] }
  signins: Binding[] = []
  runs: string[] = []
  seen: Step[] = []
  async inventory() { return new Map(this.live) }
  async execute(_g: Grant, code: string) {
    this.runs.push(code)
    return { exit: 0, output: "ok", truncated: false }
  }
  async provision(g: Grant, _check: () => void, step?: (step: Step) => void) {
    step?.("signin")
    if (this.outcome.result !== "ok") throw new SigninFailed(this.outcome)
    this.live.set(g.sandbox, "runtime-1")
    return "runtime-1"
  }
  async verify() {}
  async remove(name: string) { this.live.delete(name) }
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: "id-" + provider, type: "pirlo-web-login", keys: Object.keys(p.values), version: p.version }
  }
  async storeCredential(provider: string, key: string, _update: boolean, _profile: string, variable: string, copies = {}) {
    this.providers.set(provider, { values: { [variable]: key, ...copies }, version: (this.providers.get(provider)?.version ?? 0) + 1 })
  }
  async deleteCredential(provider: string) { this.providers.delete(provider) }
  async signin(binding: Binding, _name: string, step?: (step: Step) => void) {
    this.signins.push(binding)
    step?.("signin")
    return this.outcome
  }
}

function fixture() {
  services.length = 0
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const registry = new Registry(store, () => time).load()
  const controller = new Controller(store, runtime, () => time, true)
  registry.attach(controller)
  const agents = controller.agents!
  const gateway = agents.gateway(agents.pair({ code: agents.pairing().code, name: "home" }).token)!
  const agent = agents.agent(agents.sync(gateway, { agents: ["helper"] })[0].enrollment)!
  const login = (web: object = LOGIN, password: unknown = PASSWORD) => registry.login({ web, password })
  const ask = (resource: string, extra: object = {}) => controller.request({ resource, operation: "view", purpose: "Read my orders",
    seconds: 300, agent: "helper", task: randomBytes(8).toString("hex"), ...extra }, "gw/test", agent)
  const approve = async (g: Grant) => {
    controller.decide(g.id, { decision: "approve", revision: g.revision })
    await controller.idle()
    return controller.status(g.id)
  }
  return { runtime, store, registry, controller, agent, login, ask, approve, advance: (ms: number) => { time += ms } }
}

test("one step saves a login: the service joins the catalog, the password goes to OpenShell and nowhere else", async () => {
  const { runtime, store, registry, controller, login } = fixture()
  assert.equal(controller.vault, undefined)
  const item = await login()
  assert.equal(registry.view().natives.find(n => n.entry === "web")!.state, "registered")
  assert.deepEqual(item.web, { ...LOGIN, hosts: ["shop.example.test", "login.example.test"], passwordHosts: ["login.example.test"] })
  assert.deepEqual([item.host, item.port, item.service, item.adapter], ["shop.example.test", 443, "web", "pirlo-web-login"])
  // Two copies: as it is for forms, and escaped for JSON, which reads back as the same password.
  const { values } = runtime.providers.get(item.provider)!
  assert.equal(values.PIRLO_WEB_PASSWORD, PASSWORD)
  assert.equal(JSON.parse('"' + values.PIRLO_WEB_JSON_PASSWORD + '"'), PASSWORD)
  const everything = JSON.stringify([item, controller.vault!.view(), registry.view(), controller.resources()])
    + ["vault", "vault_activity", "registry"].map(t => JSON.stringify(store.db.prepare(`SELECT * FROM ${t}`).all())).join()
  for (const secret of Object.values(values)) assert.ok(!everything.includes(secret) && !everything.includes(JSON.stringify(secret).slice(1, -1)))
  // A second website is one more item of the same service; the same account twice is refused.
  await login({ ...LOGIN, start: "https://other.example.test/", signin: undefined, title: undefined })
  assert.deepEqual(controller.resources().map(r => [r.title, r.label]).sort(), [["Example Shop", "shop.example.test · reader@example.test"],
    ["other.example.test", "other.example.test · reader@example.test"]])
  await assert.rejects(login(), rejected(409))
})

test("bad addresses, user names and passwords are refused before anything is saved, with a reason that echoes nothing", async () => {
  const { registry, runtime, login } = fixture()
  const bad: [object, RegExp][] = [
    [{ start: "http://shop.example.test/" }, /https/], [{ start: "shop.example.test" }, /not a web address/],
    [{ start: "https://a:b@shop.example.test/" }, /user name or password/], [{ start: "https://192.168.1.20/" }, /website name/],
    [{ start: "https://localhost/" }, /website name/], [{ signin: "https://[::1]/" }, /website name/], [{ user: "" }, /user name/],
    [{ user: "a\nb" }, /user name/], [{ title: "x".repeat(61) }, /name must/], [{ hosts: ["*.example.test"] }, /not valid/],
    [{ hosts: ["shop.example.test/path"] }, /not valid/], [{ passwordHosts: ["10.0.0.1"] }, /not valid/],
  ]
  for (const [change, reason] of bad) await assert.rejects(login({ ...LOGIN, ...change }), rejected(400, reason))
  for (const password of ["", "a\nb", "a\0b", "x".repeat(257), 5, null]) await assert.rejects(login(LOGIN, password), rejected(400))
  await assert.rejects(login({ ...LOGIN, extra: 1 }), rejected(400))
  assert.equal(runtime.providers.size, 0)
  assert.equal(registry.view().natives.find(n => n.entry === "web")!.state, "available")
  assert.equal(webPassword("ö"), "ö")
  assert.deepEqual(["a.test", "a.test:8443", "a.test:443", "a.test:0", "a.test:70000", "A.test", "a_b.test", "a", "1.2.3.4"].map(webHost),
    [true, true, false, false, false, false, false, false, false])
  // Checking a saved login again gives the same login.
  const saved = webLogin({ ...LOGIN, hosts: ["cdn.example.test:8443"], passwordHosts: ["id.example.test"] })
  assert.deepEqual(webLogin(saved), saved)
})

test("the password is bound only while Pirlo signs in, only on its host; the agent's policy has no trace of it", async () => {
  const { controller, login, ask } = fixture()
  const item = await login({ ...LOGIN, hosts: ["cdn.example.test:8443"] })
  const { scope } = ask(item.id)
  const names = (p: typeof scope.policy) => p.network_policies[item.provider].endpoints
  const during = names(scope.web!.policy)
  assert.deepEqual(during.map(e => [e.host, e.port, !!e.credential_binding, !!e.request_body_credential_rewrite]),
    [["shop.example.test", 443, false, false], ["login.example.test", 443, true, true], ["cdn.example.test", 8443, false, false]])
  assert.ok(during.every(e => e.enforcement === "enforce" && e.protocol === "rest"))
  // Pirlo starts the sandbox without the binding, and the agent works without it.
  for (const p of [scope.policy, unbound(scope.web!.policy)]) assert.doesNotMatch(JSON.stringify(p), /credential/)
  assert.deepEqual((names(scope.policy)[0].rules as { allow: { method: string, path: string } }[]).map(r => r.allow.method + " " + r.allow.path),
    ["GET /**", "HEAD /**", "OPTIONS /**"])
  assert.deepEqual(scope.policy.network_policies[item.provider].binaries, [{ path: "/ms-playwright/chromium-1259/chrome-linux64/chrome" }])
  // OpenShell fixes the file rules when the sandbox starts, so every policy must carry the same ones.
  assert.deepEqual(scope.policy.filesystem_policy, unbound(scope.web!.policy).filesystem_policy)
  // Verification: exactly this policy, and no provider layer.
  const applied = { ...scope.policy, network_policies: { [item.provider]: { ...scope.policy.network_policies[item.provider], name: item.provider } } }
  assert.ok(matchesPolicy(scope.policy, applied))
  assert.ok(!matchesPolicy(scope.policy, { ...applied, network_policies: { ...applied.network_policies,
    [providerRule(item.provider)]: { name: providerRule(item.provider) } } }))
  assert.ok(!matchesPolicy(scope.policy, { ...applied, filesystem_policy: { read_write: ["/"] } }))
  assert.equal(controller.status(ask(item.id, { operation: "use" }).id).scope.title, "Use the account")
})

test("a grant signs in first, says what it is doing, then runs the agent's JavaScript", async () => {
  const { runtime, controller, store, login, ask, approve } = fixture()
  const item = await login()
  assert.throws(() => ask(item.id, { seconds: 60 }), rejected(400, /at least 120/))
  const g = await approve(ask(item.id))
  assert.equal(g.state, "active")
  assert.equal(controller.vault!.get(item.id).test?.result, "ok")
  const { output } = await controller.execute(g.id, "gw/test", { code: "return await page.title()" })
  assert.deepEqual([output, runtime.runs], ["ok", ["return await page.title()"]])
  // The password cannot change under a live grant, and a changed login closes nothing silently.
  await assert.rejects(controller.vault!.rotate(item.id, { key: NEXT }), rejected(409))
  await assert.rejects(controller.vault!.setLogin(item.id, { web: LOGIN }), rejected(409))
  controller.close(g.id, "released")
  await controller.idle()
  assert.equal(controller.status(g.id).state, "closed")
  assert.ok(!JSON.stringify(store.db.prepare("SELECT record FROM grants").all()).includes("thetic"))
})

test("a refused password stops every further try until the owner acts, so an agent cannot lock the account", async () => {
  const { runtime, controller, login, ask, approve } = fixture()
  const item = await login()
  runtime.outcome = { result: "password_rejected", refused: [] }
  const g = await approve(ask(item.id))
  assert.deepEqual([g.state, g.reason], ["closed", "signin_password_rejected"])
  assert.equal(controller.vault!.get(item.id).test?.result, "password_rejected")
  assert.throws(() => ask(item.id), rejected(409))
  // A new password clears it. A site that did not answer never blocks.
  await controller.vault!.rotate(item.id, { key: NEXT })
  assert.equal(runtime.providers.get(item.provider)!.values.PIRLO_WEB_PASSWORD, NEXT)
  runtime.outcome = { result: "unreachable", refused: [] }
  assert.equal((await approve(ask(item.id))).reason, "signin_unreachable")
  runtime.outcome = { result: "ok", refused: [] }
  assert.equal((await approve(ask(item.id))).state, "active")
})

test("the check reports what the site needs, and the owner's change starts a new revision", async () => {
  const { runtime, controller, login, ask } = fixture()
  const item = await login()
  const vault = controller.vault!
  runtime.outcome = { result: "password_elsewhere", refused: ["cdn.example.test"], host: "id.example.test" }
  vault.test(item.id, {})
  assert.match(vault.view().items[0].busy!, /test/)
  await vault.job
  assert.deepEqual(vault.get(item.id).test, { at: 1000, ...runtime.outcome })
  assert.deepEqual(runtime.signins[0].web, item.web)
  const waiting = ask(item.id)
  const changed = await vault.setLogin(item.id, { web: { ...item.web, hosts: [...item.web!.hosts, "cdn.example.test"], passwordHosts: ["id.example.test"] } })
  assert.deepEqual(changed.web!.passwordHosts, ["id.example.test"])
  assert.deepEqual(changed.web!.hosts, ["shop.example.test", "login.example.test", "id.example.test", "cdn.example.test"])
  assert.notEqual(changed.revision, item.revision)
  assert.equal(changed.test, undefined)
  // What the owner was asked before the change can no longer be approved.
  assert.deepEqual([controller.status(waiting.id).state, controller.status(waiting.id).reason], ["denied", "credential_changed"])
  // A login is not a key: the desktop key page and the key routes stay out of it.
  assert.throws(() => vault.openDrop({ service: "web", host: "shop.example.test", port: 443 }), rejected(400))
  await assert.rejects(vault.add({ service: "web", host: "shop.example.test", port: 443, key: PASSWORD }), rejected(400))
  assert.deepEqual(await vault.remove(item.id, {}), { removed: item.id })
  assert.equal(runtime.providers.size, 0)
})

test("the owner's one-tap rule covers viewing only, with time to sign in", async () => {
  const { controller, agent, login } = fixture()
  const item = await login()
  const rules = controller.starterRules({ agent: agent.id, resource: item.id })
  assert.deepEqual(rules.map(r => [r!.operation, r!.mode, r!.seconds]), [["view", "ask", 300]])
})

test("what the sandbox reports is checked: unknown results fail and only real, new host names are kept", () => {
  const login = webLogin(LOGIN)
  const say = (value: unknown) => signinResult(`noise\nPIRLO-SIGNIN ${JSON.stringify(value)}\n`, login)
  assert.deepEqual(say({ result: "ok", refused: ["cdn.example.test", "cdn.example.test", "shop.example.test", "<b>x</b>", "localhost", 5] }),
    { result: "ok", refused: ["cdn.example.test"] })
  assert.deepEqual(say({ result: "password_elsewhere", refused: "x", host: "id.example.test" }), { result: "password_elsewhere", refused: [], host: "id.example.test" })
  assert.deepEqual(say({ result: "password_elsewhere", host: "<img>" }), { result: "password_elsewhere", refused: [] })
  for (const line of ["", "PIRLO-SIGNIN {", "PIRLO-SIGNIN {\"result\":\"fine\"}"]) assert.equal(signinResult(line, login).result, "setup_failed")
})

test("the web service file allows whole-site methods only, and no destination or header", () => {
  const source = readFileSync(new URL("../services/web/operations.yaml", import.meta.url), "utf8")
  const service = loadService(source)
  assert.deepEqual(Object.keys(service.operations), ["view", "use"])
  assert.equal(service.vault!.hosts, "website")
  for (const [from, to] of [["GET /**", "GET /orders"], ["GET /**", "TRACE /**"], ["pirlo-web-login", "pirlo-protect"],
    ["max_seconds: 600", "max_seconds: 601"], ["PIRLO_WEB_JSON_PASSWORD", "PIRLO_WEB_PASSWORD"], ["protocol: web", "protocol: web\nparams: {}"]])
    assert.throws(() => loadService(source.replace(from, to)), /Service file/)
})

test("over HTTP only the owner saves a login, agents see a browser and never the user name, and a restart keeps it", async () => {
  // A stand-in OpenShell that keeps provider names and versions only, and records its command lines.
  const state = join(work, "provider")
  const calls = join(work, "calls")
  writeFileSync(join(work, "openshell"), `#!/bin/sh
echo "$@" >> ${calls}
[ "$1 $2" = "sandbox list" ] && { echo '{"sandboxes":[]}'; exit 0; }
[ "$1 $2" = "provider list" ] && { [ -f ${state} ] && cat ${state} || echo '{"providers":[]}'; exit 0; }
[ "$1 $2" = "provider create" ] && { [ -n "$PIRLO_WEB_PASSWORD" ] && [ -n "$PIRLO_WEB_JSON_PASSWORD" ] || exit 1
  echo "{\\"providers\\":[{\\"id\\":\\"p1\\",\\"name\\":\\"$4\\",\\"type\\":\\"$6\\",\\"credential_keys\\":[\\"PIRLO_WEB_JSON_PASSWORD\\",\\"PIRLO_WEB_PASSWORD\\"],\\"resource_version\\":1}]}" > ${state}; exit 0; }
exit 1
`)
  chmodSync(join(work, "openshell"), 0o755)
  const OWNER = randomBytes(32).toString("hex"), CLIENT = randomBytes(32).toString("hex")
  const env = { PATH: work + ":" + process.env.PATH, HOME: work, PIRLO_DB: join(work, "web.db"), PIRLO_OWNER_TOKEN: OWNER,
    PIRLO_CLIENT_TOKEN: CLIENT, PIRLO_PAIRED: "1", PIRLO_PORT: "18791", PIRLO_CATALOG_ONLY: "1" }
  const call = async (path: string, token: string, body?: unknown, headers = {}) => {
    const res = await fetch("http://127.0.0.1:18791" + path, { method: body === undefined ? "GET" : "POST",
      headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body) })
    return { status: res.status, data: await res.json() }
  }
  let log = ""
  const start = async () => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./server.ts", import.meta.url))], { env, stdio: ["ignore", "pipe", "pipe"] })
    for (const out of [child.stdout, child.stderr]) out.on("data", chunk => { log += chunk })
    for (let i = 0; ; i++) {
      try {
        if ((await call("/v1/console", OWNER)).status === 200) return child
      } catch {}
      assert.ok(i < 100, "server did not start: " + log)
      await new Promise(resolve => setTimeout(resolve, 100))
    }
  }
  const stop = (child: ReturnType<typeof spawn>) => new Promise(resolve => { child.on("exit", resolve); child.kill() })
  let child = await start()
  try {
    const body = { web: LOGIN, password: PASSWORD }
    assert.equal((await call("/v1/logins", CLIENT, body)).status, 403)
    const { data: { code } } = await call("/v1/pairings", OWNER, {})
    const { data: { token } } = await call("/v1/pair", "none", { code, name: "home" })
    assert.equal((await call("/v1/agents", token, { agents: ["helper"] })).status, 200)
    const as = { "x-pirlo-agent": "helper", "x-pirlo-session": "a".repeat(64) }
    assert.equal((await call("/v1/logins", token, body, as)).status, 404)
    const bad = await call("/v1/logins", OWNER, { ...body, web: { ...LOGIN, start: "http://shop.example.test/" } })
    assert.deepEqual([bad.status, bad.data.reason], [400, "The website must start with https://."])
    const added = await call("/v1/logins", OWNER, body)
    assert.equal(added.status, 200)
    const cells = (await call("/v1/access", token, undefined, as)).data
    assert.deepEqual(cells.map((c: { operation: string }) => c.operation), ["view", "use"])
    assert.deepEqual([cells[0].service, cells[0].mode, cells[0].header, cells[0].credentialVariable, cells[0].browser.start],
      ["Example Shop", "first", null, null, LOGIN.start])
    assert.match(cells[0].about, /^The owner's account on shop\.example\.test/)
    assert.ok(!JSON.stringify(cells).includes(LOGIN.user))
    await stop(child)
    child = await start()
    const { data } = await call("/v1/console", OWNER)
    assert.equal(data.vault.items[0].web.user, LOGIN.user)
    assert.equal(data.vault.items[0].mismatch, undefined)
    // Not in any answer, the log, the database files or a command line.
    const files = ["web.db", "calls"].map(f => readFileSync(join(work, f), "latin1")).join()
    for (const part of ["thetic", "pass\\"]) assert.ok(!(JSON.stringify([added, data, cells]) + log + files).includes(part))
  } finally {
    await stop(child)
  }
})
