import assert from "node:assert/strict"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import type { Grant } from "./store.ts"

// A second adapter loads with no controller changes: only its operations file differs.
process.env.PIRLO_SERVICE = fileURLToPath(new URL("../services/status-lab/operations.yaml", import.meta.url))
const { Controller } = await import("./controller.ts")
const { Failure, Store } = await import("./store.ts")

const TOKEN = ["synthetic", "status", "value"].join("-")

test("the second synthetic adapter adds, tests and grants through the same Vault", async () => {
  const providers = new Map<string, { key: string, version: number }>()
  const probes: string[] = []
  const runtime = {
    inventory: async () => new Map<string, string>(),
    provision: async () => "runtime-1",
    verify: async (_g: Grant) => {},
    execute: async () => ({ exit: 0, output: "", truncated: false }),
    remove: async () => {},
    credential: async (name: string) => {
      const p = providers.get(name)
      return p && { id: "id", type: "pirlo-status-lab", keys: ["STATUS_API_TOKEN"], version: p.version }
    },
    storeCredential: async (name: string, key: string) => { providers.set(name, { key, version: 1 }) },
    deleteCredential: async (name: string) => { providers.delete(name) },
    probe: async (binding: { host: string, port: number }) => { probes.push(binding.host + ":" + binding.port); return "ok" },
  }
  const c = new Controller(new Store(":memory:"), runtime, () => 1000)
  await assert.rejects(c.vault!.add({ host: "10.0.0.5", port: 18769, fields: { site: "north" }, key: TOKEN }),
    (e: unknown) => e instanceof Failure && e.status === 400)
  const item = await c.vault!.add({ host: "host.openshell.internal", port: 18769, fields: { site: "north" }, key: TOKEN })
  assert.deepEqual([...providers.keys()], [item.provider])
  assert.match(item.provider, /^status-api-[0-9a-f]{8}$/)
  c.vault!.test(item.id, {})
  await c.vault!.job
  assert.deepEqual(probes, ["host.openshell.internal:18769"])
  const g = c.request({ operation: "read", task: "t", agent: "a", purpose: "Read the site", seconds: 60 })
  const endpoint = g.scope.policy.network_policies[item.provider].endpoints[0]
  assert.equal(endpoint.allowed_ips, undefined)
  assert.deepEqual(endpoint.rules, [{ allow: { method: "GET", path: "/status/v1/sites/north" } }])
})
