import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { loadService } from "./service.ts"

// One service per controller, read once at startup. PIRLO_SERVICE selects another file.
const file = process.env.PIRLO_SERVICE ?? new URL("../services/protect-mock/operations.yaml", import.meta.url)
export const config = loadService(readFileSync(file, "utf8"))
export const { image, binary } = config
// What a worker's code needs to reach the service. The key itself never leaves OpenShell.
export const service = {
  title: config.title, url: `https://${config.host}:${config.port}`, header: config.header, reference: config.variable,
}
export const catalog = Object.fromEntries(Object.entries(config.operations).map(([id, op]) =>
  [id, { title: op.title, description: op.description, routes: op.routes, maxSeconds: op.maxSeconds }]))
export type Operation = string

export function policy(operation: Operation, bound = true) {
  const endpoint = {
    host: config.host, port: config.port, protocol: "rest", enforcement: "enforce",
    rules: catalog[operation].routes.map(allow => ({ allow: { method: allow.method, path: allow.path } })),
    ...(bound ? { credential_binding: { provider: config.provider } } : {}),
  }
  const rules = { endpoints: [endpoint], binaries: [{ path: binary }] }
  return { version: 1, network_policies: { [config.provider]: rules } }
}

export function scope(operation: Operation) {
  return {
    operation, service: config.title, title: catalog[operation].title, description: catalog[operation].description, image,
    policy: policy(operation), profile: config.profile, header: config.header,
    output: "The agent's own Python code runs in this sandbox. It sees a placeholder, not the key. "
      + "Up to 4,000 characters of output return to the agent.",
    expiry: "Controller timer. Access may continue during an outage.",
  }
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
