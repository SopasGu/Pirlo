import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { X509Certificate } from "node:crypto"
import dgram from "node:dgram"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"
import tls from "node:tls"
import { fileURLToPath } from "node:url"
import type { Runtime } from "./controller.ts"
import type { Binding } from "./catalog.ts"
import type { Grant } from "./store.ts"

process.env.PIRLO_SERVICE = fileURLToPath(new URL("./testdata/protect-fields.yaml", import.meta.url))
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")
const { Relay, RELAY_HOST, fingerprintOf } = await import("./relay.ts")
const { discover, inspect, parseAnnouncement } = await import("./lan.ts")

const KEY = ["synthetic", "onboarding", "value"].join("-")
const CAMERA = "0123456789abcdef01234567"
const OTHER = "89abcdef0123456789abcdef"
const console_ = { service: "camera", host: "192.168.1.1", port: 443 }
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

// Two self-signed device certificates shaped like a UniFi console's: unifi.local, no IP address.
const work = mkdtempSync(join(tmpdir(), "pirlo-onboarding-"))
after(() => rmSync(work, { recursive: true, force: true }))
function selfSigned(name: string) {
  execFileSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", "2",
    "-subj", "/CN=unifi.local", "-addext", "subjectAltName=DNS:unifi.local,DNS:localhost",
    "-keyout", join(work, name + ".key"), "-out", join(work, name + ".pem")], { stdio: "ignore" })
  const cert = readFileSync(join(work, name + ".pem")), key = readFileSync(join(work, name + ".key"))
  return { cert, key, pin: fingerprintOf(new X509Certificate(cert).raw) }
}
const deviceA = selfSigned("a"), deviceB = selfSigned("b"), relayCert = selfSigned("relay")

class Lab implements Runtime {
  providers = new Map<string, { key: string, version: number, id: string }>()
  reads: Array<{ binding: Binding, path: string }> = []
  reply: { result: string, options?: unknown } = { result: "ok", options: [[CAMERA, "Front door"], [OTHER, "Garage\u0007"]] }
  async inventory() { return new Map<string, string>() }
  async execute() { return { exit: 0, output: "", truncated: false } }
  async provision(_g: Grant) { return "id" }
  async verify() {}
  async remove() {}
  async credential(provider: string) {
    const p = this.providers.get(provider)
    return p && { id: p.id, type: "pirlo-protect", keys: ["PROTECT_API_KEY"], version: p.version }
  }
  async storeCredential(provider: string, key: string) {
    this.providers.set(provider, { key, version: 1, id: "id-" + provider })
  }
  async deleteCredential(provider: string) { this.providers.delete(provider) }
  async probe() { return "ok" }
  async choices(binding: Binding, _name: string, route: { path: string }) {
    this.reads.push({ binding, path: route.path })
    return this.reply
  }
}

function fixture(withRelay = true) {
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const relay = withRelay ? new Relay({ listen: "127.0.0.1", ports: [28800, 28809], cert: relayCert.cert, key: relayCert.key }) : undefined
  const c = new Controller(store, runtime, () => time, true, relay)
  after(() => relay?.closeAll())
  return { c, runtime, store, relay, vault: c.vault!, advance: (ms: number) => { time += ms } }
}

const settle = async (c: InstanceType<typeof Controller>) => {
  await c.vault!.job
}

test("a key can come first: the item waits for its fields and cannot be granted until then", async () => {
  const { c, runtime, vault } = fixture(false)
  const item = await vault.add({ ...console_, key: KEY })
  assert.deepEqual(vault.view().items[0].missing, ["camera", "preset"])
  assert.throws(() => vault.binding(item.id), rejected(409))
  assert.deepEqual(c.resources(), [])

  // The pick list reads the camera list with the item's key, through the runtime only.
  assert.throws(() => vault.choices(item.id, { field: "preset" }), rejected(400))
  vault.choices(item.id, { field: "camera" })
  await settle(c)
  assert.equal(runtime.reads[0].path, "/proxy/protect/integration/v1/cameras")
  const picked = vault.view().items[0].picked!
  assert.deepEqual(picked.options, [{ id: CAMERA, label: "Front door" }, { id: OTHER, label: "Garage" }])
  // A reply means the key works, so it counts as the test.
  assert.equal(vault.get(item.id).test?.result, "ok")

  await assert.rejects(vault.setFields(item.id, { fields: { camera: CAMERA } }), rejected(400))
  const set = await vault.setFields(item.id, { fields: { camera: CAMERA, preset: "1" } })
  assert.notEqual(set.revision, item.revision)
  assert.deepEqual(set.names, { camera: "Front door" })
  assert.equal(vault.binding(item.id).fields.camera, CAMERA)
  assert.match(c.resources()[0].label, /Front door/)
})

test("pick lists keep only valid values and printable names", async () => {
  const { c, runtime, vault } = fixture(false)
  const item = await vault.add({ ...console_, key: KEY })
  runtime.reply = { result: "ok", options: [["../x", "bad"], [CAMERA, "A".repeat(200)], [CAMERA, "dup"], "junk", [12, "num"]] }
  vault.choices(item.id, { field: "camera" })
  await settle(c)
  assert.deepEqual(vault.view().items[0].picked!.options, [{ id: CAMERA, label: "A".repeat(80) }])
  runtime.reply = { result: "key_rejected" }
  vault.choices(item.id, { field: "camera" })
  await settle(c)
  assert.equal(vault.view().items[0].picked!.result, "key_rejected")
  assert.deepEqual(vault.view().items[0].picked!.options, [])
})

test("a pinned console is reached only through its relay, and a new certificate stops it", async () => {
  const { vault: noRelay } = fixture(false)
  await assert.rejects(noRelay.add({ ...console_, key: KEY, pin: deviceA.pin }), rejected(400))

  const { c, relay, vault } = fixture()
  await assert.rejects(vault.add({ ...console_, key: KEY, pin: "AB" }), rejected(400))
  const item = await vault.add({ ...console_, key: KEY, pin: deviceA.pin, fields: { camera: CAMERA, preset: "1" } })
  assert.equal(item.relay, 28800)
  const binding = vault.binding(item.id)
  assert.equal(binding.host, RELAY_HOST)
  assert.equal(binding.port, 28800)
  // The policy OpenShell enforces names the relay, never the console.
  const policy = JSON.stringify(c.currentScope({ scope: { serviceId: "camera", operation: "status", resource: item.id } } as Grant).policy)
  assert.ok(policy.includes(RELAY_HOST) && !policy.includes(console_.host))
  assert.equal(relay!.servers.get(item.id)?.target.pin, deviceA.pin)

  // The relay saw another certificate: the item is blocked until the owner trusts the new one.
  relay!.mismatch(item.id)
  assert.ok(vault.get(item.id).pinFailed)
  assert.throws(() => vault.binding(item.id), rejected(409))
  const trusted = await vault.trust(item.id, { pin: deviceB.pin })
  assert.equal(trusted.pinFailed, undefined)
  assert.notEqual(trusted.revision, item.revision)
  assert.equal(relay!.servers.get(item.id)?.target.pin, deviceB.pin)
  assert.equal(vault.binding(item.id).port, 28800)

  await vault.remove(item.id, {})
  assert.equal(relay!.servers.size, 0)
})

test("the relay passes bytes only to the device whose certificate was pinned", async () => {
  // A stand-in device on loopback that records what it receives.
  const received: string[] = []
  const serve = (cert: typeof deviceA) => new Promise<tls.Server>(resolve => {
    const server = tls.createServer({ cert: cert.cert, key: cert.key }, socket => {
      socket.on("data", d => {
        received.push(d.toString())
        socket.write("device:" + d.toString())
      })
      socket.on("error", () => {})
    })
    server.listen(0, "127.0.0.1", () => resolve(server))
  })
  const device = await serve(deviceA)
  after(() => device.close())
  const port = (device.address() as { port: number }).port
  const mismatches: string[] = []
  const relay = new Relay({ listen: "127.0.0.1", ports: [28810, 28819], cert: relayCert.cert, key: relayCert.key },
    id => mismatches.push(id))
  after(() => relay.closeAll())
  const talk = () => new Promise<string>(resolve => {
    const client = tls.connect({ host: "127.0.0.1", port: 28810, rejectUnauthorized: false }, () => client.write("hello"))
    let got = ""
    client.on("data", d => { got += d.toString(); client.end() })
    client.on("close", () => resolve(got))
    client.on("error", () => resolve(got))
  })

  await relay.open({ id: "a", host: "127.0.0.1", port, pin: deviceA.pin, relay: 28810 })
  assert.equal(await talk(), "device:hello")
  assert.deepEqual(received, ["hello"])

  // Pinned to another certificate: the device never receives a byte and the owner is told.
  await relay.open({ id: "a", host: "127.0.0.1", port, pin: deviceB.pin, relay: 28810 })
  assert.equal(await talk(), "")
  assert.deepEqual(received, ["hello"])
  assert.deepEqual(mismatches, ["a"])
})

test("the desktop key page adds one item with one key, once, within five minutes", async () => {
  const { c, runtime, vault, advance } = fixture()
  assert.deepEqual(vault.dropView(), { waiting: null })
  await assert.rejects(vault.dropKey({ key: KEY }), rejected(410))
  assert.throws(() => vault.openDrop({ ...console_, host: "8.8.8.8" }), rejected(400))
  vault.openDrop({ ...console_, pin: deviceA.pin })
  assert.deepEqual(vault.dropView(), { waiting: { title: "UniFi Protect", host: console_.host, expires: 1000 + 300_000, keyLimit: 512 } })
  await assert.rejects(vault.dropKey({ key: KEY, extra: 1 }), rejected(400))
  assert.deepEqual(await vault.dropKey({ key: KEY }), { saved: true })
  const drop = vault.view().drop!
  assert.equal(drop.state, "done")
  const item = vault.get(drop.item!)
  assert.equal(item.pin, deviceA.pin)
  assert.equal(runtime.providers.get(item.provider)?.key, KEY)
  assert.ok(!JSON.stringify(vault.view()).includes(KEY))
  // Spent: a second key is refused, and the page shows nothing waiting.
  await assert.rejects(vault.dropKey({ key: KEY }), rejected(410))
  assert.deepEqual(vault.dropView(), { waiting: null })

  vault.openDrop({ service: "camera", host: "192.168.1.2", port: 443 })
  advance(300_001)
  assert.deepEqual(vault.dropView(), { waiting: null })
  await assert.rejects(vault.dropKey({ key: KEY }), rejected(410))
  vault.openDrop({ service: "camera", host: "192.168.1.2", port: 443 })
  vault.closeDrop({})
  await assert.rejects(vault.dropKey({ key: KEY }), rejected(410))
  void c
})

test("starter rules let one agent ask for the read-only operations, and nothing else", async () => {
  const { c, vault } = fixture(false)
  const agents = c.agents!
  const { token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const [main] = agents.sync(agents.gateway(token)!, { agents: ["main"] }).map(a => agents.agent(a.enrollment)!)
  const item = await vault.add({ ...console_, key: KEY, fields: { camera: CAMERA, preset: "1" } })
  assert.throws(() => c.starterRules({ agent: main.id, resource: "nope" }), rejected(404))
  const rules = c.starterRules({ agent: main.id, resource: item.id })
  // Protect's camera status is a read; the front-door check moves the camera, so it stays Never.
  assert.deepEqual(rules.map(r => [r!.operation, r!.mode, r!.seconds]), [["status", "ask", 120]])
  assert.deepEqual(agents.rules().map(r => r.operation), ["status"])
  // Again: cells already set stay as they are.
  assert.deepEqual(c.starterRules({ agent: main.id, resource: item.id }), [])
})

test("discovery reads UniFi announcements, and inspection reads a certificate without sending anything", async () => {
  const announcement = (name: string, model: string) => {
    const tlv = (tag: number, value: string) => Buffer.concat([Buffer.from([tag, 0, value.length]), Buffer.from(value)])
    const body = Buffer.concat([tlv(0x0b, name), tlv(0x0c, model)])
    return Buffer.concat([Buffer.from([1, 0, 0, body.length]), body])
  }
  assert.deepEqual(parseAnnouncement(announcement("Dream Machine Pro", "UDMPRO")), { name: "Dream Machine Pro", model: "UDMPRO" })
  assert.equal(parseAnnouncement(Buffer.from([2, 0, 0, 0])), undefined)

  const responder = dgram.createSocket("udp4")
  responder.on("message", (_m, from) => responder.send(announcement("Dream Machine Pro", "UDMPRO"), from.port, from.address))
  await new Promise<void>(resolve => responder.bind(0, "127.0.0.1", () => resolve()))
  after(() => responder.close())
  const found = await discover({ target: "127.0.0.1", port: responder.address().port, wait: 300, accept: () => true })
  assert.deepEqual(found, [{ host: "127.0.0.1", name: "Dream Machine Pro", model: "UDMPRO", console: true }])
  // Only private addresses count by default.
  assert.deepEqual(await discover({ target: "127.0.0.1", port: responder.address().port, wait: 300 }), [])

  let bytes = 0
  const device = tls.createServer({ cert: deviceA.cert, key: deviceA.key }, s => { s.on("data", d => { bytes += d.length }); s.on("error", () => {}) })
  await new Promise<void>(resolve => device.listen(0, "127.0.0.1", () => resolve()))
  after(() => device.close())
  const cert = await inspect("127.0.0.1", (device.address() as { port: number }).port)
  assert.equal(cert.sha256, deviceA.pin)
  assert.deepEqual([cert.subject, cert.names, cert.selfSigned, cert.verified], ["unifi.local", ["unifi.local", "localhost"], true, false])
  assert.equal(bytes, 0)
  await assert.rejects(inspect("127.0.0.1", 1, 1000))
})
