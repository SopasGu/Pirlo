import { mcpRules, type ToolRule } from "./mcp.ts"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isIPv4 } from "node:net"
import { accessPolicy, signinPolicy, type WebLogin } from "./web.ts"
import { ANY, fieldValue, fill, LIST_MAX, loadService, requestRoutes, ROUTES_MAX, usableRoutes, type RequestValue, type Route, type Scheme, type Service } from "./service.ts"

// A request Pirlo will not take as written, with a reason the agent can act on.
export class Refused extends Error {}

export type Operation = string

// Where the key may be sent, and which OpenShell provider holds it. A fixed service has one
// destination. A Vault item supplies its own destination, fields and provider, and every grant
// records that item's revision.
export interface Binding {
  service: string, provider: string, host: string, port: number, fields: Record<string, string>,
  item?: string, revision?: string,
  // Website logins only: the login this item is, without its password.
  web?: WebLogin
}

export type Policy = { version: 1, filesystem_policy?: Record<string, unknown>, network_policies: Record<string, {
  endpoints: Array<Record<string, unknown>>, binaries: Array<{ path: string }> }> }

// A fixed service is one resource, named after it. A Vault item is a resource named by its id.
export const fixedResource = (service: string) => "service:" + service

export class ServiceDef {
  id: string
  spec: Service
  operations: Record<string, { mcp?: ToolRule, title: string, description: string, routes: Route[], maxSeconds: number,
    inputs: string[] }>
  fixed?: Binding

  constructor(spec: Service) {
    this.spec = spec
    // The provider name in the service file names the service. It is unique per controller.
    this.id = spec.provider
    this.operations = Object.fromEntries(Object.entries(spec.operations).map(([id, op]) =>
      [id, { ...(op.mcp ? { mcp: op.mcp } : {}), title: op.title,
        description: op.mcp ? op.mcp.tool + " · permitted argument values " + JSON.stringify(op.mcp.arguments) : op.description, routes: op.routes, maxSeconds: op.maxSeconds,
        inputs: op.inputs }]))
    if (spec.endpoint) this.fixed = { ...spec.endpoint, fields: {}, service: this.id, provider: spec.provider }
  }

  get title() { return this.spec.title }

  get description() { return this.spec.description }

  get inputs() { return this.spec.inputs }

  // The time a new rule gives one use. Signing in to a website takes part of it.
  get usual() { return this.spec.web ? 300 : 120 }

  // Routes as the agent sees them before asking: setup fields filled, per-request inputs still {named}.
  routes(operation: Operation, binding: Binding): Route[] {
    const keep = Object.fromEntries(this.operations[operation].inputs.map(k => [k, `{${k}}`]))
    return this.operations[operation].routes.map(r => ({ method: r.method, path: fill(r.path, { ...binding.fields, ...keep }) }))
  }

  // Whether a request for this operation must name the input: it is not optional, or every route uses it.
  required(operation: Operation, input: string) {
    return !this.spec.inputs[input].optional || this.operations[operation].routes.every(r => r.path.includes(`{${input}}`))
  }

  // The values one request supplies, checked against each input's format. Unknown names, missing
  // required inputs and values in the wrong format are refused with a reason the agent can act on: it names
  // the input and the rule, never echoes what was sent. Pick lists are checked by the caller.
  // An input may also take a list of up to 20 values, or ANY ("*") (for an input with a pick list the caller
  // turns ANY into the whole list). Repeats are dropped and a list of one is that one value. Lists keep the agent's order.
  values(operation: Operation, raw: unknown): Record<string, RequestValue> {
    const op = this.operations[operation]
    const given = raw ?? {}
    const inputs = op.inputs.length ? op.inputs.join(", ") : "none"
    if (typeof given !== "object" || Array.isArray(given)) throw new Refused(`values must map input names to values; this operation's inputs: ${inputs}.`)
    const entries = Object.entries(given as Record<string, unknown>)
    if (entries.some(([k]) => !op.inputs.includes(k))) throw new Refused(`values names an input this operation does not have; its inputs: ${inputs}.`)
    const out: [string, RequestValue][] = []
    for (const [k, raw] of entries) {
      const spec = this.spec.inputs[k]
      const rule = `${k} takes ${spec.choices ? "an option id from pirlo_list_access" : `${spec.format} text of ${spec.min} to ${spec.max} characters`}`
        + `, a list of up to ${LIST_MAX}, or "*" for any value.`
      let v = raw
      if (Array.isArray(v)) {
        const each = [...new Set(v)]
        if (!each.length) throw new Refused(`${k} is an empty list. ${rule}`)
        if (each.length > LIST_MAX) throw new Refused(`${k} lists more than ${LIST_MAX} values: give "*" to find any value instead.`)
        if (!each.every(one => fieldValue(spec, one))) throw new Refused(`A value in ${k} does not fit: ${rule}`)
        v = each.length === 1 ? each[0] : each
      } else if (v !== ANY && !fieldValue(spec, v)) throw new Refused(`${k} does not fit: ${rule}`)
      out.push([k, v as RequestValue])
    }
    const missing = op.inputs.filter(k => !this.spec.inputs[k].optional && !Object.hasOwn(given, k))
    if (missing.length) throw new Refused(`values must name ${missing.join(", ")}.`)
    const values = Object.fromEntries(out.sort(([a], [b]) => a.localeCompare(b))) as Record<string, RequestValue>
    this.bounded(operation, values)
    return values
  }

  // Whether these values open a usable, bounded set of routes.
  bounded(operation: Operation, values: Record<string, RequestValue>) {
    try {
      this.granted(operation, undefined, values)
    } catch {
      throw new Refused(`These values open more than ${ROUTES_MAX} routes or none: name fewer values, or the input the routes need.`)
    }
  }

  // Whether a request opens more than one value of some input: a list or ANY. The owner always decides those.
  static broad(values: Record<string, RequestValue> = {}) {
    return Object.values(values).some(v => v === ANY || Array.isArray(v))
  }

  // What a worker's code needs to reach the service. The key itself never leaves OpenShell.
  info(binding?: Binding): { title: string, url: string | null, header: string | null, scheme?: Scheme, reference: string | null } {
    if (binding?.web) return { title: binding.web.title, url: new URL(binding.web.start).origin, header: null, reference: null }
    return { title: this.spec.title, url: binding ? `https://${binding.host}:${binding.port}` : null,
      header: this.spec.header, ...(this.spec.scheme ? { scheme: this.spec.scheme } : {}), reference: this.spec.variable }
  }

  catalogFor(binding?: Binding) {
    if (!binding) return this.operations
    return Object.fromEntries(Object.keys(this.operations).map(id =>
      [id, { ...this.operations[id], routes: this.routes(id, binding) }]))
  }

  // The exact routes a grant opens: fields and this request's values filled in.
  // Without a binding, only checks that the values open a usable, bounded set of routes.
  granted(operation: Operation, binding: Binding | undefined, values: Record<string, RequestValue> = {}): Route[] {
    const fields = binding?.fields ?? Object.fromEntries(Object.keys(this.spec.vault?.fields ?? {}).map(k => [k, "x"]))
    return requestRoutes(this.spec.operations[operation], this.spec.inputs, values, fields)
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

  policy(operation: Operation, binding: Binding, bound = true, values: Record<string, RequestValue> = {}) {
    if (binding.web) return accessPolicy(binding.provider, this.spec.binary, binding.web, this.operations[operation].routes)
    return this.endpointPolicy(this.granted(operation, binding, values), binding, bound, this.operations[operation].mcp?.tool)
  }

  // Everything the runtime needs for one sandbox: one service, one resource revision, one operation.
  scope(operation: Operation, binding: Binding, values: Record<string, RequestValue> = {}) {
    const op = this.operations[operation]
    return {
      // Present only when the request supplied values, so grants without inputs keep their shape.
      ...(Object.keys(values).length ? { values } : {}),
      ...(op.mcp ? { mcp: { rule: op.mcp, host: binding.host, port: binding.port, path: op.routes[0].path } } : {}),
      // A website login: Pirlo signs in under the first policy, then the agent works under `policy` below.
      ...(binding.web ? { web: { ...binding.web, policy: signinPolicy(binding.provider, this.spec.binary, binding.web),
        jsonVariable: this.spec.web!.jsonVariable } } : {}),
      operation, serviceId: this.id, service: binding.web?.title ?? this.spec.title, title: op.title, description: op.description,
      resource: binding.item ?? fixedResource(this.id),
      image: this.spec.image, binary: this.spec.binary, policy: this.policy(operation, binding, true, values),
      profile: this.spec.profile, header: this.spec.header, variable: this.spec.variable, provider: binding.provider,
      // Present only for a bearer token, so every other grant keeps its shape.
      ...(this.spec.scheme ? { scheme: this.spec.scheme } : {}),
      ...(binding.item ? { credential: { item: binding.item, revision: binding.revision! } } : {}),
      output: binding.web ? "Pirlo signs in, removes the password from the sandbox, and then runs the agent's own JavaScript in "
        + "the signed-in browser. Up to 4,000 characters of output and up to 5 files (3 MB in all) return to the agent."
        : op.mcp ? "Pirlo calls the approved MCP tool. Only text results return to the agent." : "The agent's own Python code runs in this sandbox. It sees a placeholder, not the key. "
        + "Up to 4,000 characters of output and up to 5 files (3 MB in all) that the code saves return to the agent.",
      expiry: "Controller timer. Access may continue during an outage.",
    }
  }
}

export type Scope = ReturnType<ServiceDef["scope"]>

export function unbound(p: Policy): Policy {
  const [[name, rules]] = Object.entries(p.network_policies)
  return { ...p, network_policies: { [name]: { ...rules, endpoints: rules.endpoints.map(
    ({ credential_binding: _, request_body_credential_rewrite: __, ...endpoint }) => endpoint) } } }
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
