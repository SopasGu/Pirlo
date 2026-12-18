import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isIPv4 } from "node:net"
import { fill, loadService, type Route } from "./service.ts"

// One service per controller, read once at startup. PIRLO_SERVICE selects another file.
const file = process.env.PIRLO_SERVICE ?? new URL("../services/protect-mock/operations.yaml", import.meta.url)
export const config = loadService(readFileSync(file, "utf8"))
export const { image, binary } = config
export type Operation = string

// Where the key may be sent. A fixed service has one destination. A Vault service gets its
// destination and field values from the owner's Vault item, and every grant records that item's revision.
export interface Binding {
  host: string, port: number, fields: Record<string, string>, item?: string, revision?: string
}
export const fixed: Binding | undefined = config.endpoint && { ...config.endpoint, fields: {} }

export const catalog = Object.fromEntries(Object.entries(config.operations).map(([id, op]) =>
  [id, { title: op.title, description: op.description, routes: op.routes, maxSeconds: op.maxSeconds }]))

export function routes(operation: Operation, binding: Binding): Route[] {
  return catalog[operation].routes.map(r => ({ method: r.method, path: fill(r.path, binding.fields) }))
}

// What a worker's code needs to reach the service. The key itself never leaves OpenShell.
export function serviceFor(binding?: Binding) {
  return { title: config.title, url: binding ? `https://${binding.host}:${binding.port}` : null,
    header: config.header, reference: config.variable }
}

export const service = serviceFor(fixed)

export function catalogFor(binding?: Binding) {
  if (!binding) return catalog
  return Object.fromEntries(Object.keys(catalog).map(id => [id, { ...catalog[id], routes: routes(id, binding) }]))
}

export function endpointPolicy(allowed: Route[], binding: Binding, bound = true) {
  const endpoint = {
    host: binding.host, port: binding.port, protocol: "rest", enforcement: "enforce",
    // An address the owner entered is the only address OpenShell may connect to.
    ...(isIPv4(binding.host) ? { allowed_ips: [binding.host + "/32"] } : {}),
    rules: allowed.map(allow => ({ allow: { method: allow.method, path: allow.path } })),
    ...(bound ? { credential_binding: { provider: config.provider } } : {}),
  }
  const rules = { endpoints: [endpoint], binaries: [{ path: binary }] }
  return { version: 1, network_policies: { [config.provider]: rules } }
}

export type Policy = ReturnType<typeof endpointPolicy>

export function unbound(p: Policy): Policy {
  const rules = p.network_policies[config.provider]
  return { version: 1, network_policies: { [config.provider]: {
    ...rules, endpoints: rules.endpoints.map(({ credential_binding: _, ...endpoint }) => endpoint) } } }
}

export function policy(operation: Operation, bound = true, binding: Binding | undefined = fixed) {
  if (!binding) throw new Error("No destination")
  return endpointPolicy(routes(operation, binding), binding, bound)
}

export function scope(operation: Operation, binding: Binding | undefined = fixed) {
  if (!binding) throw new Error("No destination")
  return {
    operation, service: config.title, title: catalog[operation].title, description: catalog[operation].description, image,
    policy: policy(operation, true, binding), profile: config.profile, header: config.header,
    ...(binding.item ? { credential: { item: binding.item, revision: binding.revision! } } : {}),
    output: "The agent's own Python code runs in this sandbox. It sees a placeholder, not the key. "
      + "Up to 4,000 characters of output return to the agent.",
    expiry: "Controller timer. Access may continue during an outage.",
  }
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
