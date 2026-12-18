import { mcpRules, type ToolRule } from "./mcp.ts"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isIPv4 } from "node:net"
import { fill, loadService, type Route, type Service } from "./service.ts"

export type Operation = string

// Where the key may be sent, and which OpenShell provider holds it. A fixed service has one
// destination. A Vault item supplies its own destination, fields and provider, and every grant
// records that item's revision.
export interface Binding {
  service: string, provider: string, host: string, port: number, fields: Record<string, string>,
  item?: string, revision?: string
}

export type Policy = { version: 1, network_policies: Record<string, {
  endpoints: Array<Record<string, unknown>>, binaries: Array<{ path: string }> }> }

// A fixed service is one resource, named after it. A Vault item is a resource named by its id.
export const fixedResource = (service: string) => "service:" + service

export class ServiceDef {
  id: string
  spec: Service
  operations: Record<string, { mcp?: ToolRule, title: string, description: string, routes: Route[], maxSeconds: number }>
  fixed?: Binding

  constructor(spec: Service) {
    this.spec = spec
    // The provider name in the service file names the service. It is unique per controller.
    this.id = spec.provider
    this.operations = Object.fromEntries(Object.entries(spec.operations).map(([id, op]) =>
      [id, { ...(op.mcp ? { mcp: op.mcp } : {}), title: op.title,
        description: op.mcp ? op.mcp.tool + " · permitted argument values " + JSON.stringify(op.mcp.arguments) : op.description, routes: op.routes, maxSeconds: op.maxSeconds }]))
    if (spec.endpoint) this.fixed = { ...spec.endpoint, fields: {}, service: this.id, provider: spec.provider }
  }

  get title() { return this.spec.title }

  routes(operation: Operation, binding: Binding): Route[] {
    return this.operations[operation].routes.map(r => ({ method: r.method, path: fill(r.path, binding.fields) }))
  }

  // What a worker's code needs to reach the service. The key itself never leaves OpenShell.
  info(binding?: Binding) {
    return { title: this.spec.title, url: binding ? `https://${binding.host}:${binding.port}` : null,
      header: this.spec.header, reference: this.spec.variable }
  }

  catalogFor(binding?: Binding) {
    if (!binding) return this.operations
    return Object.fromEntries(Object.keys(this.operations).map(id =>
      [id, { ...this.operations[id], routes: this.routes(id, binding) }]))
  }

  endpointPolicy(allowed: Route[], binding: Binding, bound = true, tool?: string): Policy {
    const mcp = !!Object.values(this.operations)[0]?.mcp
    const endpoint = {
      host: binding.host, port: binding.port, protocol: mcp ? "mcp" : "rest", enforcement: "enforce",
      // An address the owner entered is the only address OpenShell may connect to.
      ...(isIPv4(binding.host) ? { allowed_ips: [binding.host + "/32"] } : {}),
      ...(mcp ? { mcp: { versions: ["2025-11-25"] } } : {}),
      rules: mcp ? mcpRules(tool) : allowed.map(allow => ({ allow: { method: allow.method, path: allow.path } })),
      ...(bound ? { credential_binding: { provider: binding.provider } } : {}),
    }
    return { version: 1, network_policies: {
      [binding.provider]: { endpoints: [endpoint], binaries: [{ path: this.spec.binary }] } } }
  }

  policy(operation: Operation, binding: Binding, bound = true) {
    return this.endpointPolicy(this.routes(operation, binding), binding, bound, this.operations[operation].mcp?.tool)
  }

  // Everything the runtime needs for one sandbox: one service, one resource revision, one operation.
  scope(operation: Operation, binding: Binding) {
    const op = this.operations[operation]
    return {
      ...(op.mcp ? { mcp: { rule: op.mcp, host: binding.host, port: binding.port, path: op.routes[0].path } } : {}),
      operation, serviceId: this.id, service: this.spec.title, title: op.title, description: op.description,
      resource: binding.item ?? fixedResource(this.id),
      image: this.spec.image, binary: this.spec.binary, policy: this.policy(operation, binding, true),
      profile: this.spec.profile, header: this.spec.header, variable: this.spec.variable, provider: binding.provider,
      ...(binding.item ? { credential: { item: binding.item, revision: binding.revision! } } : {}),
      output: op.mcp ? "Pirlo calls the approved MCP tool. Only text results return to the agent." : "The agent's own Python code runs in this sandbox. It sees a placeholder, not the key. "
        + "Up to 4,000 characters of output return to the agent.",
      expiry: "Controller timer. Access may continue during an outage.",
    }
  }
}

export type Scope = ReturnType<ServiceDef["scope"]>

export function unbound(p: Policy): Policy {
  const [[name, rules]] = Object.entries(p.network_policies)
  return { version: 1, network_policies: { [name]: {
    ...rules, endpoints: rules.endpoints.map(({ credential_binding: _, ...endpoint }) => endpoint) } } }
}

// PIRLO_SERVICES lists service files separated by commas. PIRLO_SERVICE names one. Read once at startup.
function files(): Array<string | URL> {
  if (process.env.PIRLO_CATALOG_ONLY === "1") {
    if (process.env.PIRLO_SERVICE || process.env.PIRLO_SERVICES || process.env.PIRLO_PAIRED !== "1")
      throw new Error("Catalog-only startup needs paired mode and no configured service files")
    return []
  }
  const list = process.env.PIRLO_SERVICES?.split(",").map(s => s.trim()).filter(Boolean)
  if (list?.length) return list
  return [process.env.PIRLO_SERVICE ?? new URL("../services/protect-mock/operations.yaml", import.meta.url)]
}

export function loadServices(paths: Array<string | URL>) {
  const loaded = paths.map(path => new ServiceDef(loadService(readFileSync(path, "utf8"))))
  if (new Set(loaded.map(s => s.id)).size !== loaded.length) throw new Error("Two service files use one provider name")
  return loaded
}

export const services = loadServices(files())

export function serviceById(id: string) {
  const found = services.find(s => s.id === id)
  if (!found) throw new Error("Unknown service")
  return found
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
