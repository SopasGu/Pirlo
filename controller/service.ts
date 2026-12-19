import { operationId, parseToolRule, type ToolRule } from "./mcp.ts"
import { parse } from "yaml"

export interface Route { method: string, path: string }
export interface OperationSpec { mcp?: ToolRule, title: string, description: string, routes: Route[], maxSeconds: number }
export type FieldFormat = "hex" | "slug" | "digits" | "uuid"
// `choices`: a read the owner's key makes once, through OpenShell, so the owner picks a value from a
// list instead of typing an ID. `list` is the dotted path of the array in the reply ("" for the reply
// itself); `id` and `label` name each entry's value and display name. `default` prefills the field.
export interface Choices { route: Route, list: string, id: string, label: string }
export interface FieldSpec { title: string, format: FieldFormat, min: number, max: number, choices?: Choices, default?: string }
export interface VaultSpec {
  // "private-ip": the owner enters one RFC 1918 IPv4 address. Otherwise an exact list of host names.
  hosts: "private-ip" | string[], ports: number[], fields: Record<string, FieldSpec>, test: Route, expect: number,
}
export interface Service {
  title: string, profile: string, provider: string, variable: string, header: string,
  // A fixed destination (a lab-managed key), or none when the owner adds the key in the Vault.
  endpoint?: { host: string, port: number }, vault?: VaultSpec, image: string, binary: string,
  operations: Record<string, OperationSpec>,
}

// Errors name the field, never the value: a rejected value may be a secret.
class Invalid extends Error {
  constructor(field: string, problem: string) {
    super(`Service file: ${field} ${problem}`)
  }
}

const name = /^[a-z][a-z0-9_-]{0,62}$/
const prefixes = /^(sk-|sk_live_|rk_live_|ghp_|gho_|ghu_|ghs_|github_pat_|glpat-|xox[abprs]-|AKIA|ASIA|AIza|ya29\.|eyJ)/
const segment = /^[A-Za-z0-9._~-]+$/

// Reject anything that looks like a credential rather than a name, path or sentence.
export function secretLike(value: string) {
  if (value.includes("-----BEGIN") || prefixes.test(value)) return true
  return (value.match(/[A-Za-z0-9+_=-]{32,}/g) ?? []).some(run => /[0-9]/.test(run) && /[A-Za-z]/.test(run))
}

function object(value: unknown, field: string, required: string[], optional: string[] = []) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Invalid(field, "must be a mapping")
  const keys = Object.keys(value)
  for (const key of keys)
    if (![...required, ...optional].includes(key)) throw new Invalid(field + "." + key, "is not a known field")
  for (const key of required)
    if (!keys.includes(key)) throw new Invalid(field + "." + key, "is required")
  return value as Record<string, unknown>
}

function text(value: unknown, field: string, pattern = /^[^\p{C}]{1,200}$/u) {
  if (typeof value !== "string" || !pattern.test(value)) throw new Invalid(field, "has an invalid format")
  if (secretLike(value)) throw new Invalid(field, "looks like a credential. Store keys in OpenShell, not here")
  return value
}

function integer(value: unknown, field: string, min: number, max: number) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max)
    throw new Invalid(field, `must be a whole number from ${min} to ${max}`)
  return value
}

const hostname = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
const formats: Record<FieldFormat, RegExp> = { hex: /^[0-9a-f]+$/, slug: /^[a-z0-9][a-z0-9-]*$/, digits: /^[0-9]+$/,
  uuid: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/ }

// Owner-entered values that fill route segments. The format admits only characters valid in an exact segment.
export function fieldValue(spec: FieldSpec, value: unknown) {
  // A canonical UUID is an identifier, not a key: it always looks high-entropy, so the key heuristic
  // cannot judge it. Every other format must also not look like a key.
  return typeof value === "string" && value.length >= spec.min && value.length <= spec.max
    && formats[spec.format].test(value) && (spec.format === "uuid" || !secretLike(value))
}

// Placeholders for owner-entered fields stay in the template until a Vault item fills them.
export function fill(path: string, values: Record<string, string>) {
  return path.replace(/\{([a-z][a-z0-9_]*)\}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error("Unfilled route field")
    return values[key]
  })
}

function route(value: unknown, field: string, params: Record<string, string>, fields: string[] = []): Route {
  if (typeof value !== "string") throw new Invalid(field, "must be METHOD /path")
  const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE) (\/\S*)$/.exec(value)
  if (!match) throw new Invalid(field, "must be METHOD /path")
  const [, method, template] = match
  const path = template.replace(/\{([a-z][a-z0-9_]*)\}/g, (whole, key: string) => {
    if (fields.includes(key)) return whole
    if (!Object.hasOwn(params, key)) throw new Invalid(field, `uses an undefined parameter {${key}}`)
    return params[key]
  })
  // Exact paths only: no wildcards, encodings, empty or dot segments, so the
  // owner approves the same route OpenShell matches and the service receives.
  const segments = path.split("/").slice(1)
  if (!segments.every(s => (segment.test(s) || fields.some(f => s === `{${f}}`)) && s !== "." && s !== ".."))
    throw new Invalid(field, "must be an exact path without wildcards, encoding or dot segments")
  text(path, field, /^\/\S{0,400}$/)
  return { method, path }
}

function vaultSpec(value: unknown, params: Record<string, string>, mcp: boolean): VaultSpec {
  const v = object(value, "vault", ["destination", "test"], ["fields"])
  const destination = object(v.destination, "vault.destination", ["hosts", "ports"])
  let hosts: VaultSpec["hosts"]
  if (destination.hosts === "private-ip") hosts = "private-ip"
  else if (Array.isArray(destination.hosts) && destination.hosts.length >= 1 && destination.hosts.length <= 8)
    hosts = destination.hosts.map((h, i) => text(h, `vault.destination.hosts[${i}]`, hostname))
  else throw new Invalid("vault.destination.hosts", "must be private-ip or a list of 1 to 8 host names")
  if (!Array.isArray(destination.ports) || destination.ports.length < 1 || destination.ports.length > 4)
    throw new Invalid("vault.destination.ports", "must list 1 to 4 ports")
  const ports = destination.ports.map((p, i) => integer(p, `vault.destination.ports[${i}]`, 1, 65535))
  const rawFields = v.fields === undefined ? {} : object(v.fields, "vault.fields", [], Object.keys(v.fields ?? {}))
  const fields: Record<string, FieldSpec> = Object.create(null)
  for (const [key, raw] of Object.entries(rawFields)) {
    const field = "vault.fields." + key
    text(key, field, /^[a-z][a-z0-9_]{0,31}$/)
    if (Object.hasOwn(params, key)) throw new Invalid(field, "repeats a fixed parameter")
    const f = object(raw, field, ["title", "format", "min", "max"], ["choices", "default"])
    if (typeof f.format !== "string" || !Object.hasOwn(formats, f.format)) throw new Invalid(field + ".format", "must be hex, slug, digits or uuid")
    const min = integer(f.min, field + ".min", 1, 64)
    fields[key] = { title: text(f.title, field + ".title", /^[^\p{C}]{1,60}$/u), format: f.format as FieldFormat,
      min, max: integer(f.max, field + ".max", min, 64) }
    if (f.default !== undefined) {
      if (!fieldValue(fields[key], f.default)) throw new Invalid(field + ".default", "does not fit the field")
      fields[key].default = f.default as string
    }
    if (f.choices !== undefined) {
      const c = object(f.choices, field + ".choices", ["route", "list", "id", "label"])
      // Earlier fields may fill the route, so a camera list can lead to that camera's settings.
      const read = route(c.route, field + ".choices.route", params, Object.keys(fields).filter(k => k !== key))
      if (read.method !== "GET") throw new Invalid(field + ".choices.route", "must be a GET route")
      fields[key].choices = { route: read,
        list: c.list === "" ? "" : text(c.list, field + ".choices.list", /^[A-Za-z][A-Za-z0-9_]{0,31}(\.[A-Za-z][A-Za-z0-9_]{0,31}){0,3}$/),
        id: text(c.id, field + ".choices.id", /^[A-Za-z][A-Za-z0-9_]{0,31}$/),
        label: text(c.label, field + ".choices.label", /^[A-Za-z][A-Za-z0-9_]{0,31}$/) }
    }
  }
  const test = object(v.test, "vault.test", ["route", "expect"])
  const probe = route(test.route, "vault.test.route", params)
  if (mcp && probe.method !== "POST") throw new Invalid("vault.test.route", "MCP requires POST")
  if (!mcp && probe.method !== "GET") throw new Invalid("vault.test.route", "must be a GET route")
  return { hosts, ports, fields, test: probe, expect: integer(test.expect, "vault.test.expect", 200, 299) }
}

function fixedEndpoint(value: unknown) {
  const endpoint = object(value, "service.endpoint", ["host", "port"])
  return { host: text(endpoint.host, "service.endpoint.host", hostname),
    port: integer(endpoint.port, "service.endpoint.port", 1, 65535) }
}

export function loadService(source: string): Service {
  let data: unknown
  try {
    data = parse(source, { schema: "core", uniqueKeys: true, maxAliasCount: 0, strict: true, prettyErrors: false })
  } catch {
    throw new Invalid("file", "is not valid YAML")
  }
  const root = object(data, "root", ["service", "operations"], ["params", "vault", "protocol"])
  const s = object(root.service, "service", ["title", "profile", "provider", "credential", "sandbox"], ["endpoint"])
  const credential = object(s.credential, "service.credential", ["variable", "header"])
  if ((s.endpoint === undefined) === (root.vault === undefined))
    throw new Invalid("service.endpoint", "must be set for a fixed destination, or omitted when the file has a vault section")
  const sandbox = object(s.sandbox, "service.sandbox", ["image", "binary"])
  const rawParams = root.params === undefined ? {} : object(root.params, "params", [], Object.keys(root.params ?? {}))
  const params: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawParams)) {
    text(key, "params", /^[a-z][a-z0-9_]{0,31}$/)
    params[key] = text(value, "params." + key, /^[A-Za-z0-9._~-]{1,64}$/)
  }
  const mcp = root.protocol === "mcp"
  if (root.protocol !== undefined && !mcp) throw new Invalid("protocol", "is unsupported")
  if (mcp && (!root.vault || credential.header !== "X-API-Key" || credential.variable !== "PIRLO_MCP_KEY"
      || s.profile !== "pirlo-mcp")) throw new Invalid("protocol", "requires the MCP Vault profile")
  const vault = root.vault === undefined ? undefined : vaultSpec(root.vault, params, mcp)
  const fieldNames = vault ? Object.keys(vault.fields) : []
  const image = sandbox.image
  if (typeof image !== "string" || !/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/.test(image))
    throw new Invalid("service.sandbox.image", "must be pinned by sha256 digest")
  const rawOperations = object(root.operations, "operations", [], Object.keys(root.operations ?? {}))
  const ids = Object.keys(rawOperations)
  if (ids.length < 1 || ids.length > 32) throw new Invalid("operations", "must define 1 to 32 operations")
  const operations: Record<string, OperationSpec> = Object.create(null)
  for (const id of ids) {
    const field = "operations." + id
    text(id, field, /^[a-z][a-z0-9_]{0,31}$/)
    const op = object(rawOperations[id], field, ["title", "description", "allow", "max_seconds", ...(mcp ? ["mcp"] : [])])
    if (!Array.isArray(op.allow) || op.allow.length < 1 || op.allow.length > 16)
      throw new Invalid(field + ".allow", "must list 1 to 16 routes")
    const routes = op.allow.map((r, i) => route(r, `${field}.allow[${i}]`, params, fieldNames))
    if (new Set(routes.map(r => r.method + " " + r.path)).size !== routes.length)
      throw new Invalid(field + ".allow", "repeats a route")
    const rule = mcp ? parseToolRule(op.mcp, secretLike) : undefined
    if (rule && (operationId(rule) !== id || routes.length !== 1 || routes[0].method !== "POST"
        || routes[0].path !== vault!.test.path)) throw new Invalid(field, "must match its MCP rule and endpoint")
    operations[id] = {
      ...(rule ? { mcp: rule } : {}),
      title: text(op.title, field + ".title", /^[^\p{C}]{1,60}$/u),
      description: text(op.description, field + ".description", /^[^\p{C}]{1,300}$/u),
      routes, maxSeconds: integer(op.max_seconds, field + ".max_seconds", 1, 300),
    }
  }
  return {
    title: text(s.title, "service.title", /^[^\p{C}]{1,60}$/u),
    profile: text(s.profile, "service.profile", name),
    provider: text(s.provider, "service.provider", name),
    variable: text(credential.variable, "service.credential.variable", /^[A-Z][A-Z0-9_]{0,63}$/),
    header: text(credential.header, "service.credential.header", /^[A-Za-z0-9-]{1,64}$/),
    ...(s.endpoint === undefined ? { vault } : { endpoint: fixedEndpoint(s.endpoint) }),
    image, binary: text(sandbox.binary, "service.sandbox.binary", /^(\/[A-Za-z0-9._-]+)+$/),
    operations,
  }
}
