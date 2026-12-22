// The real controller app for the phone onboarding test, with stand-ins for what needs hardware:
// OpenShell (a runtime that keeps keys in memory and answers pick lists), the LAN (one console that
// answers discovery and shows a UniFi-style certificate), and Tailscale Serve (a local proxy that adds
// the owner's identity headers, as Serve does). Nothing here reaches a real gateway or network.
import { execFileSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync } from "node:fs"
import http from "node:http"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Binding } from "../../controller/catalog.ts"
import type { ListRead, Runtime, Step } from "../../controller/controller.ts"
import type { Grant } from "../../controller/store.ts"
import type { SigninResult } from "../../controller/web.ts"

const work = mkdtempSync(join(tmpdir(), "pirlo-onboard-"))
process.on("exit", () => rmSync(work, { recursive: true, force: true }))
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(0))
const sockets = join(work, "run")
mkdirSync(sockets, { mode: 0o700 })
execFileSync(new URL("../../controller/relay-cert.sh", import.meta.url).pathname, [work, "127.0.0.1"], { stdio: "ignore" })

const OWNER = "owner@example.test"
const PHONE = 18787, DESK = 18788
const ownerOrigin = "https://pirlo.example.test", dropOrigin = "https://pirlo.example.test:8443"
Object.assign(process.env, {
  PIRLO_DB: join(work, "pirlo.db"), PIRLO_CLIENT_TOKEN: process.env.ONBOARD_CLIENT, PIRLO_PAIRED: "1", PIRLO_PORT: "18786",
  PIRLO_SERVICES: ["network", "protect"].map(s => new URL(`../../services/${s}/operations.yaml`, import.meta.url).pathname).join(","),
  PIRLO_OWNER_SOCKET: join(sockets, "owner.sock"), PIRLO_OWNER_LOGIN: OWNER, PIRLO_OWNER_ORIGIN: ownerOrigin,
  PIRLO_DROP_SOCKET: join(sockets, "drop.sock"), PIRLO_DROP_ORIGIN: dropOrigin,
  PIRLO_RELAY_LISTEN: "127.0.0.1", PIRLO_RELAY_PORTS: "28850-28859",
  PIRLO_RELAY_CERT: join(work, "relay.pem"), PIRLO_RELAY_KEY: join(work, "relay.key"),
})

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const SITES = [["6f1c8e2a-5d4b-4f6e-9a8b-1c2d3e4f5a6b", "Default"], ["0b9e8d7c-6a5f-4e3d-8c2b-1a0f9e8d7c6b", "Guest network"]]
const DEVICES = [["2c4e6a8b-1d3f-4a5b-9c7d-8e0f1a2b3c4d", "Office switch"]]
const CAMERAS = [["65f1a2b3c4d5e6f708192a3b", "Front Door"], ["65f1a2b3c4d5e6f708192a3c", "Garage"], ["65f1a2b3c4d5e6f708192a3d", "Backyard"]]

class Stand implements Runtime {
  keys = new Map<string, { key: string, version: number }>()
  async inventory() { return new Map<string, string>() }
  // Paced like a real setup, so the phone can show each OpenShell step.
  async provision(g: Grant, _check: () => void, step: (step: Step) => void = () => {}) {
    for (const s of ["start", "attach", "policy", "wait", ...(g.scope.web ? ["signin", "detach"] as const : [])] as const) { step(s); await pause(g.scope.web ? 1700 : 700) }
    return "stand-in"
  }
  async verify() {}
  async execute() { return { exit: 0, output: "", truncated: false } }
  async remove() {}
  async credential(provider: string) {
    const p = this.keys.get(provider)
    if (provider.startsWith("web-")) return p && { id: "id-" + provider, type: "pirlo-web-login",
      keys: ["PIRLO_WEB_PASSWORD", "PIRLO_WEB_JSON_PASSWORD"], version: p.version }
    const variable = provider.startsWith("network") ? "NETWORK_API_KEY" : "PROTECT_API_KEY"
    return p && { id: "id-" + provider, type: provider.startsWith("network") ? "pirlo-network" : "pirlo-protect",
      keys: [variable], version: p.version }
  }
  async storeCredential(provider: string, key: string) {
    this.keys.set(provider, { key, version: (this.keys.get(provider)?.version ?? 0) + 1 })
  }
  async deleteCredential(provider: string) { this.keys.delete(provider) }
  // A key starting with "wrong" is refused by the stand-in console, as a real one would refuse it.
  private works(binding: Binding) { return !this.keys.get(binding.provider)?.key.startsWith("wrong") }
  async probe(binding: Binding) {
    await pause(1200)
    return this.works(binding) ? "ok" : "key_rejected"
  }
  // Like the real runtime: one sandbox for the key check and the lists, reporting each step.
  async check(binding: Binding, _name: string, lists: ListRead[], step: (step: Step) => void = () => {}) {
    for (const s of ["start", "attach", "policy", "wait", "request"] as const) { step(s); await pause(600) }
    const found: Record<string, unknown> = {}
    const result = this.works(binding) ? "ok" : "key_rejected"
    for (const l of result === "ok" ? lists : []) {
      step(`list:${l.key}`)
      await pause(600)
      found[l.key] = l.route.path.endsWith("/devices") ? DEVICES : CAMERAS
    }
    step("remove")
    await pause(300)
    return { result, lists: found }
  }
  // A website whose sign-in page posts the password to another address, and whose pages use two more.
  // As in reality, each problem only shows once the one before it is solved.
  async signin(binding: Binding, _name: string, step: (step: Step) => void = () => {}): Promise<SigninResult> {
    for (const s of ["start", "attach", "policy", "wait", "signin", "remove"] as const) { step(s); await pause(s === "attach" || s === "signin" ? 1700 : 400) }
    const web = binding.web!
    const refused = ["static.example.test", "ads.example.test"].filter(h => !web.hosts.includes(h))
    if (!this.works(binding)) return { result: "password_rejected", refused }
    if (!web.passwordHosts.includes("id.example.test")) return { result: "password_elsewhere", refused, host: "id.example.test" }
    return { result: "ok", refused }
  }
  async choices(binding: Binding, _name: string, route: { path: string }) {
    await pause(1500)
    if (!this.works(binding)) return { result: "key_rejected" }
    return { result: "ok", options: route.path.endsWith("/sites") ? SITES : route.path.endsWith("/devices") ? DEVICES : CAMERAS }
  }
}

const { start } = await import("../../controller/app.ts")
await start(process.env, new Stand(), {
  // A push service: the test reads which device each alert went to and checks it is encrypted.
  post: async (url, init) => {
    console.log("ALERT " + JSON.stringify({ url, encoding: init.headers["Content-Encoding"], bytes: init.body.length }))
    return { status: 201 }
  },
  discover: async () => { await pause(900); return [{ host: "192.168.1.1", name: "Dream Machine Pro", model: "UDMPRO", console: true }] },
  inspect: async (host: string) => {
    await pause(300)
    if (host !== "192.168.1.1") throw new Error("unreachable")
    return { sha256: "0433f1ce4560cdfb7a1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a6978", subject: "unifi.local", issuer: "unifi.local",
      names: ["unifi.local", "localhost"], notAfter: Date.parse("2029-02-27T05:06:26Z"), selfSigned: true, verified: false }
  },
})

// Tailscale Serve, as the controller sees it: the owner's login, the original host, HTTPS.
function serve(port: number, socket: string, origin: string) {
  http.createServer((req, res) => {
    const headers = { ...req.headers, host: "localhost", "x-forwarded-host": new URL(origin).host, "x-forwarded-proto": "https",
      "tailscale-user-login": OWNER, ...(req.headers.origin ? { origin } : {}) }
    const upstream = http.request({ socketPath: socket, path: req.url, method: req.method, headers }, reply => {
      res.writeHead(reply.statusCode ?? 502, reply.headers)
      reply.pipe(res)
    })
    upstream.on("error", () => res.writeHead(502).end())
    req.pipe(upstream)
  }).listen(port, "127.0.0.1")
}
serve(PHONE, process.env.PIRLO_OWNER_SOCKET!, ownerOrigin)
serve(DESK, process.env.PIRLO_DROP_SOCKET!, dropOrigin)
console.log("onboarding stand-in ready")
