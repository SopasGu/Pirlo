import assert from "node:assert/strict"
import test from "node:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { authorize, operationId, parseToolRule } from "./mcp.ts"
import { loadService, secretLike } from "./service.ts"
import { ServiceDef } from "./catalog.ts"

const file = (name: string) => fileURLToPath(new URL("../tests/mcp/" + name, import.meta.url))
const snapshot = readFileSync(file("service.json"), "utf8")
const service = new ServiceDef(loadService(snapshot))
const [id] = Object.keys(service.operations)
const rule = service.operations[id].mcp!

test("a tool snapshot grants nothing beyond the explicit selection", () => {
  const importer = fileURLToPath(new URL("./import-mcp.py", import.meta.url))
  const generated = execFileSync("python3", [importer, file("list.json"), file("selection.json")], { encoding: "utf8" })
  assert.equal(generated, snapshot)
  assert.deepEqual(Object.keys(service.operations), [operationId(rule)])
  const binding = { host: "host.openshell.internal", port: 18773, service: service.id, provider: "lab", fields: {} }
  const endpoint = service.policy(id, binding).network_policies.lab.endpoints[0]
  assert.equal(endpoint.protocol, "mcp")
  assert.deepEqual(endpoint.rules, ["initialize", "notifications/initialized", "tools/list", "tools/call"].map(method =>
    ({ allow: method === "tools/call" ? { method, params: { name: { any: ["move_camera"] } } } : { method } })))
  assert.throws(() => loadService(snapshot.replace("front_door", "backyard")))
  assert.throws(() => loadService(snapshot.replace("move_camera", "bad").replaceAll("move_camera", "bad")))
  assert.throws(() => loadService(snapshot.replace("POST /mcp", "POST /other")))
})

test("MCP arguments require exact names and scalar values with no coercion", () => {
  const valid = { camera: "front_door", preset: 1 }
  assert.deepEqual({ ...authorize(rule, valid) }, valid)
  for (const args of [null, [], {}, { ...valid, preset: true }, { ...valid, preset: "1" }, { ...valid, preset: 2 },
    { ...valid, camera: "backyard" }, { ...valid, camera: [valid.camera] }, { ...valid, tool: "other" },
    Object.create(valid)]) assert.throws(() => authorize(rule, args))
  for (const args of [{ camera: [] }, { camera: ["*"], preset: [{}] }, { constructor: [1] }])
    assert.throws(() => parseToolRule({ ...rule, arguments: args }, secretLike))
})
