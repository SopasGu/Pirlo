import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"
import { fieldValue, loadService, secretLike } from "./service.ts"

const shipped = readFileSync(new URL("../services/protect-mock/operations.yaml", import.meta.url), "utf8")
const image = "python:3.12-slim@sha256:" + "a".repeat(64)
const minimal = (extra = "", op = "    allow: [GET /items]\n") => `service:
  title: Example
  description: An example API for tests.
  profile: example-profile
  provider: example
  credential: { variable: EXAMPLE_KEY, header: Authorization }
  endpoint: { host: api.example.com, port: 443 }
  sandbox: { image: "${image}", binary: /usr/bin/python3 }
${extra}operations:
  read:
    title: Read items
    description: List items.
    max_seconds: 60
${op}`

function rejects(source: string, field: RegExp) {
  assert.throws(() => loadService(source), (error: Error) => field.test(error.message))
}

test("the shipped service file loads into exact routes", () => {
  const service = loadService(shipped)
  assert.equal(service.provider, "camera")
  assert.equal(service.variable, "PROTECT_API_KEY")
  assert.deepEqual(service.operations.front.routes, [
    { method: "POST", path: "/proxy/protect/integration/v1/cameras/demo/ptz/goto/1" },
    { method: "GET", path: "/proxy/protect/integration/v1/cameras/demo/snapshot" },
  ])
  assert.equal(service.operations.status.maxSeconds, 300)
})

test("a second service needs only a new file", () => {
  const service = loadService(minimal())
  assert.deepEqual(service.endpoint, { host: "api.example.com", port: 443 })
  assert.deepEqual(service.operations.read.routes, [{ method: "GET", path: "/items" }])
})

test("secret-shaped values are refused without echoing them", () => {
  const leaks = [
    "sk-live-" + "Ab3".repeat(12), "ghp_" + "x1".repeat(18), "AKIA" + "ABCDEFGH12345678",
    "eyJhbGciOiJIUzI1NiJ9.e30.abc", "Q2xhdWRlIGlzIGEgc2VjcmV0IGtleSAxMjM0NTY3ODkw",
  ]
  for (const leak of leaks) {
    assert.ok(secretLike(leak), leak)
    assert.throws(() => loadService(minimal().replace("title: Example", `title: "${leak}"`)),
      (error: Error) => /service\.title looks like a credential/.test(error.message) && !error.message.includes(leak))
  }
  rejects(minimal("params:\n  token: " + "a1".repeat(20) + "\n"), /params\.token/)
  assert.ok(!secretLike("Move to preset 1 and read current snapshots repeatedly, in any order."))
  assert.ok(!secretLike("/proxy/protect/integration/v1/cameras/demo/snapshot"))
})

test("a key field or any unknown field is refused", () => {
  rejects(minimal().replace("  title: Example", "  title: Example\n  api_key: hunter2"), /service\.api_key is not a known field/)
  // Agents read the description every turn to know when the service is the one to use.
  rejects(minimal().replace("  description: An example API for tests.\n", ""), /service\.description is required/)
  rejects(minimal().replace("An example API for tests.", "API"), /service\.description/)
  rejects(minimal().replace("An example API for tests.", "x".repeat(201)), /service\.description/)
  rejects(minimal().replace("max_seconds: 60", "max_seconds: 60\n    key: x"), /operations\.read\.key/)
  rejects(minimal("secrets: {}\n"), /root\.secrets/)
})

test("routes must be exact", () => {
  for (const route of ["GET /items/*", "GET /items/**", "GET /items/../admin", "GET /items/%2e%2e", "GET //items",
    "GET /items/", "GET items", "TRACE /items", "get /items", "GET /items?x=1", "GET /a b"])
    rejects(minimal("", `    allow: ["${route}"]\n`), /allow\[0\]/)
  rejects(minimal("", "    allow: [\"GET /items/{missing}\"]\n"), /undefined parameter/)
  rejects(minimal("", "    allow: [GET /items, GET /items]\n"), /repeats a route/)
  rejects(minimal("", "    allow: []\n"), /1 to 16 routes/)
})

test("names, limits and images are bounded", () => {
  rejects(minimal().replace("max_seconds: 60", "max_seconds: 301"), /max_seconds/)
  rejects(minimal().replace(image, "python:3.12-slim"), /pinned by sha256/)
  rejects(minimal().replace("EXAMPLE_KEY", "example-key"), /credential\.variable/)
  rejects(minimal().replace("api.example.com", "http://api.example.com"), /endpoint\.host/)
  rejects(minimal().replace("  read:", "  Read:"), /operations\.Read/)
  rejects("service: [", /not valid YAML/)
  rejects(minimal() + "operations: {}\n", /not valid YAML/)
  rejects("a: &x 1\nb: *x\n", /not valid YAML|root/)
})

const vaulted = (vault = `vault:
  destination: { hosts: private-ip, ports: [443] }
  fields:
    site: { title: Site, format: slug, min: 1, max: 16 }
  test: { route: GET /ping, expect: 200 }
`, op = '    allow: ["GET /sites/{site}"]\n') => minimal(vault, op).replace("  endpoint: { host: api.example.com, port: 443 }\n", "")

test("a Vault service leaves the destination and fields to the owner", () => {
  const service = loadService(vaulted())
  assert.equal(service.endpoint, undefined)
  assert.deepEqual(service.vault?.hosts, "private-ip")
  assert.deepEqual(service.operations.read.routes, [{ method: "GET", path: "/sites/{site}" }])
  for (const file of ["protect", "protect-lab", "status-lab"])
    assert.ok(loadService(readFileSync(new URL(`../services/${file}/operations.yaml`, import.meta.url), "utf8")).vault)
})

test("a Vault section is strict", () => {
  rejects(minimal("vault:\n  destination: { hosts: private-ip, ports: [443] }\n  test: { route: GET /ping, expect: 200 }\n"),
    /service\.endpoint must be set/)
  rejects(vaulted().replace(/^vault:[\s\S]*?(?=operations:)/m, ""), /service\.endpoint must be set/)
  rejects(vaulted().replace("hosts: private-ip", "hosts: any"), /vault\.destination\.hosts/)
  rejects(vaulted().replace("hosts: private-ip", "hosts: [\"http://x\"]"), /hosts\[0\]/)
  rejects(vaulted().replace("ports: [443]", "ports: []"), /vault\.destination\.ports/)
  rejects(vaulted().replace("format: slug", "format: regex"), /vault\.fields\.site\.format/)
  rejects(vaulted().replace("max: 16", "max: 65"), /vault\.fields\.site\.max/)
  rejects(vaulted().replace("GET /ping", "POST /ping"), /vault\.test\.route must be a GET route/)
  rejects(vaulted().replace("GET /ping,", "\"GET /ping/{site}\","), /undefined parameter/)
  rejects(vaulted().replace("expect: 200", "expect: 302"), /vault\.test\.expect/)
  rejects(vaulted(undefined, '    allow: ["GET /sites/{other}"]\n'), /undefined parameter/)
  rejects(vaulted(undefined, '    allow: ["GET /sites/x{site}"]\n'), /exact path/)
  rejects(vaulted().replace("  test:", "  key: abc\n  test:"), /vault\.key is not a known field/)
})

test("a UUID field takes only the canonical form, and the key check still guards every other format", () => {
  const uuid = { title: "Site ID", format: "uuid" as const, min: 36, max: 36 }
  const site = "88f7af54-98f8-306a-a1c7-c9349722b1f6"
  assert.ok(secretLike(site))
  assert.ok(fieldValue(uuid, site))
  for (const bad of [site.toUpperCase(), site.replace(/-/g, "x"), site.slice(1) + "/", " " + site.slice(1)])
    assert.ok(!fieldValue(uuid, bad), bad)
  assert.ok(!fieldValue({ title: "Name", format: "slug", min: 1, max: 64 }, "k1-" + "ab12".repeat(9)))
})

test("per-request inputs are named, formatted, used, and kept apart from setup fields", () => {
  const input = (extra = "") => `inputs:\n  item: { title: Item, format: digits, min: 1, max: 4${extra} }\n`
  const service = loadService(minimal(input(), "    allow:\n      - GET /items\n      - GET /items/{item}\n"))
  assert.deepEqual(service.inputs.item, { title: "Item", format: "digits", min: 1, max: 4 })
  assert.deepEqual(service.operations.read.inputs, ["item"])
  assert.equal(loadService(minimal(input(", optional: true"), "    allow:\n      - GET /items/{item}\n")).inputs.item.optional, true)
  // An input no route uses, a placeholder that is no input, an inexact segment, a bad option.
  rejects(minimal(input()), /inputs\.item is not used/)
  rejects(minimal("", "    allow:\n      - GET /items/{item}\n"), /undefined parameter \{item\}/)
  rejects(minimal(input(), "    allow:\n      - GET /items/x{item}\n"), /exact path/)
  rejects(minimal(input(", optional: yes"), "    allow:\n      - GET /items/{item}\n"), /inputs\.item/)
  rejects(minimal(input(", default: \"1\""), "    allow:\n      - GET /items/{item}\n"), /inputs\.item\.default is not a known field/)
  // A pick list is read with the owner's key, so it needs a Vault item.
  rejects(minimal(input(", choices: { route: GET /items, list: \"\", id: id, label: name }"),
    "    allow:\n      - GET /items/{item}\n"), /needs a vault section/)
})
