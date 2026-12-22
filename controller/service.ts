import { operationId, parseToolRule, type ToolRule } from "./mcp.ts"
import { parse } from "yaml"

export interface Route { method: string, path: string }
// `inputs`: the per-request values (see InputSpec) this operation's routes use.
export interface OperationSpec { mcp?: ToolRule, title: string, description: string, routes: Route[], maxSeconds: number,
  inputs: string[] }
export type FieldFormat = "hex" | "slug" | "digits" | "uuid"
// `choices`: a read the owner's key makes once, through OpenShell, so the owner picks a value from a
// list instead of typing an ID. `list` is the dotted path of the array in the reply ("" for the reply
// itself); `id` and `label` name each entry's value and display name. `default` prefills the field.
export interface Choices { route: Route, list: string, id: string, label: string }
export interface FieldSpec { title: string, format: FieldFormat, min: number, max: number, choices?: Choices, default?: string }
// A value the agent supplies with each request, such as which camera or device. The owner sees it
// before approving, and the grant opens only the routes it fills. With `choices`, only a value from
// the device's own list is accepted. `optional`: routes that use it are left out when it is not given.
export interface InputSpec extends FieldSpec { optional?: boolean }
export interface VaultSpec {
  // "private-ip": the owner enters one RFC 1918 IPv4 address. "website": a login names its own websites
  // (see web.ts). Otherwise an exact list of host names.
  hosts: "private-ip" | "website" | string[], ports: number[], fields: Record<string, FieldSpec>, test: Route, expect: number,
}
// How the key is written in its header. Without a scheme the key is the whole header value. With `bearer`
// the header is Authorization and its value is "Bearer " and the key: the owner still adds the key alone.
export type Scheme = "bearer"
export const authPrefix = (scheme?: Scheme) => scheme === "bearer" ? "Bearer " : ""

// The two OpenShell provider profiles an MCP service can use, and the only credential each one takes.
const MCP_KEY = { profile: "pirlo-mcp", variable: "PIRLO_MCP_KEY", header: "X-API-Key", scheme: undefined }
// The one trusted profile for bearer tokens (services/bearer/profile.yaml), shared by OpenAPI imports,
// MCP servers and hand-written files.
export const BEARER = { profile: "pirlo-bearer", variable: "PIRLO_BEARER_TOKEN", header: "Authorization", scheme: "bearer" } as const

export interface Service {
  title: string, profile: string, provider: string, variable: string, header: string, scheme?: Scheme,
  // One sentence an agent reads to know when this service is the one to use. Written by the service's
  // author, shown to agents every turn: say what it reaches, not how to use it.
  description: string,
  // A fixed destination (a lab-managed key), or none when the owner adds the key in the Vault.
  endpoint?: { host: string, port: number }, vault?: VaultSpec, image: string, binary: string,
  inputs: Record<string, InputSpec>, operations: Record<string, OperationSpec>,
  // Website logins: Pirlo signs in and the agent gets a browser. `jsonVariable` holds the password
  // escaped for JSON.
  web?: { jsonVariable: string },
}

// Errors name the field, never the value: a rejected value may be a secret.
class Invalid extends Error {
  constructor(field: string, problem: string) {
    super(`Service file: ${field} ${problem}`)
  }
}

const name = /^[a-z][a-z0-9_-]{0,62}$/
// A website grant spends up to a minute signing in, and browser work is slower than an API call.
const WEB_SECONDS = 600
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
// With partial, placeholders not in values stay for a later fill.
export function fill(path: string, values: Record<string, string>, partial = false) {
  return path.replace(/\{([a-z][a-z0-9_]*)\}/g, (whole, key: string) => {
    if (!Object.hasOwn(values, key)) {
      if (partial) return whole
      throw new Error("Unfilled route field")
    }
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

// One value: a setup field the owner picks, or a per-request input. `earlier` fields may fill its pick-list route.
function fieldSpec(raw: unknown, field: string, key: string, params: Record<string, string>, earlier: string[],
                   input = false): InputSpec {
  text(key, field, /^[a-z][a-z0-9_]{0,31}$/)
  if (Object.hasOwn(params, key)) throw new Invalid(field, "repeats a fixed parameter")
  const f = object(raw, field, ["title", "format", "min", "max"], ["choices", ...(input ? ["optional"] : ["default"])])
  if (typeof f.format !== "string" || !Object.hasOwn(formats, f.format)) throw new Invalid(field + ".format", "must be hex, slug, digits or uuid")
  const min = integer(f.min, field + ".min", 1, 64)
  const spec: InputSpec = { title: text(f.title, field + ".title", /^[^\p{C}]{1,60}$/u), format: f.format as FieldFormat,
    min, max: integer(f.max, field + ".max", min, 64) }
  if (f.default !== undefined) {
    if (!fieldValue(spec, f.default)) throw new Invalid(field + ".default", "does not fit the field")
    spec.default = f.default as string
  }
  if (f.optional !== undefined) {
    if (typeof f.optional !== "boolean") throw new Invalid(field + ".optional", "must be true or false")
    if (f.optional) spec.optional = true
  }
  if (f.choices !== undefined) {
    const c = object(f.choices, field + ".choices", ["route", "list", "id", "label"])
    // Earlier fields may fill the route, so a camera list can lead to that camera's settings.
    const read = route(c.route, field + ".choices.route", params, earlier)
    if (read.method !== "GET") throw new Invalid(field + ".choices.route", "must be a GET route")
    spec.choices = { route: read,
      list: c.list === "" ? "" : text(c.list, field + ".choices.list", /^[A-Za-z][A-Za-z0-9_]{0,31}(\.[A-Za-z][A-Za-z0-9_]{0,31}){0,3}$/),
      id: text(c.id, field + ".choices.id", /^[A-Za-z][A-Za-z0-9_]{0,31}$/),
      label: text(c.label, field + ".choices.label", /^[A-Za-z][A-Za-z0-9_]{0,31}$/) }
  }
  return spec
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
  for (const [key, raw] of Object.entries(rawFields))
    fields[key] = fieldSpec(raw, "vault.fields." + key, key, params, Object.keys(fields))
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
  if ((data as Record<string, unknown> | null)?.protocol === "web") return loadWeb(data)
  const root = object(data, "root", ["service", "operations"], ["params", "vault", "inputs", "protocol"])
  const s = object(root.service, "service", ["title", "description", "profile", "provider", "credential", "sandbox"], ["endpoint"])
  const credential = object(s.credential, "service.credential", ["variable", "header"], ["scheme"])
  // The word Bearer belongs to one header. Anywhere else it would be part of a key the service refuses.
  if (credential.scheme !== undefined && (credential.scheme !== "bearer" || credential.header !== BEARER.header))
    throw new Invalid("service.credential.scheme", "must be bearer, with the Authorization header")
  const uses = (known: typeof MCP_KEY | typeof BEARER) => s.profile === known.profile && credential.variable === known.variable
    && credential.header === known.header && credential.scheme === known.scheme
  if (s.profile === BEARER.profile && !uses(BEARER))
    throw new Invalid("service.credential", "must be PIRLO_BEARER_TOKEN, Authorization and scheme bearer for this profile")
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
  if (mcp && (!root.vault || !(uses(MCP_KEY) || uses(BEARER))))
    throw new Invalid("protocol", "requires a vault section and the MCP or bearer profile")
  const vault = root.vault === undefined ? undefined : vaultSpec(root.vault, params, mcp)
  const fieldNames = vault ? Object.keys(vault.fields) : []
  if (mcp && root.inputs !== undefined) throw new Invalid("inputs", "are not supported with MCP")
  const rawInputs = root.inputs === undefined ? {} : object(root.inputs, "inputs", [], Object.keys(root.inputs ?? {}))
  if (Object.keys(rawInputs).length > 8) throw new Invalid("inputs", "must define at most 8 inputs")
  const inputs: Record<string, InputSpec> = Object.create(null)
  for (const [key, raw] of Object.entries(rawInputs)) {
    if (fieldNames.includes(key)) throw new Invalid("inputs." + key, "repeats a vault field")
    // A pick list is read with the owner's key, so it needs a Vault item. Its route may use setup fields only.
    inputs[key] = fieldSpec(raw, "inputs." + key, key, params, fieldNames, true)
    if (inputs[key].choices && !vault) throw new Invalid("inputs." + key + ".choices", "needs a vault section")
  }
  const placeholders = [...fieldNames, ...Object.keys(inputs)]
  const image = pinnedImage(sandbox.image)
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
    const routes = op.allow.map((r, i) => route(r, `${field}.allow[${i}]`, params, placeholders))
    if (new Set(routes.map(r => r.method + " " + r.path)).size !== routes.length)
      throw new Invalid(field + ".allow", "repeats a route")
    const rule = mcp ? parseToolRule(op.mcp, secretLike) : undefined
    if (rule && (operationId(rule) !== id || routes.length !== 1 || routes[0].method !== "POST"
        || routes[0].path !== vault!.test.path)) throw new Invalid(field, "must match its MCP rule and endpoint")
    const used = Object.keys(inputs).filter(k => routes.some(r => r.path.includes(`{${k}}`)))
    operations[id] = {
      ...(rule ? { mcp: rule } : {}), inputs: used,
      title: text(op.title, field + ".title", /^[^\p{C}]{1,60}$/u),
      description: text(op.description, field + ".description", /^[^\p{C}]{1,300}$/u),
      routes, maxSeconds: integer(op.max_seconds, field + ".max_seconds", 1, 300),
    }
  }
  return {
    title: text(s.title, "service.title", /^[^\p{C}]{1,60}$/u),
    description: text(s.description, "service.description", /^[^\p{C}]{10,200}$/u),
    profile: text(s.profile, "service.profile", name),
    provider: text(s.provider, "service.provider", name),
    variable: text(credential.variable, "service.credential.variable", variable),
    header: text(credential.header, "service.credential.header", /^[A-Za-z0-9-]{1,64}$/),
    ...(credential.scheme === "bearer" ? { scheme: "bearer" as const } : {}),
    ...(s.endpoint === undefined ? { vault } : { endpoint: fixedEndpoint(s.endpoint) }),
    image, binary: text(sandbox.binary, "service.sandbox.binary", /^(\/[A-Za-z0-9._-]+)+$/),
    inputs: checkUsed(inputs, operations), operations,
  }
}

function pinnedImage(image: unknown) {
  if (typeof image !== "string" || !/^[a-z0-9][a-z0-9._/-]*(:[A-Za-z0-9._-]+)?@sha256:[0-9a-f]{64}$/.test(image))
    throw new Invalid("service.sandbox.image", "must be pinned by sha256 digest")
  return image
}

const variable = /^[A-Z][A-Z0-9_]{0,63}$/

// `protocol: web`: website logins. Each login names its own websites, so the file has no destination,
// and a route is one method over the whole site: a browser cannot be held to a list of exact paths.
function loadWeb(data: unknown): Service {
  const root = object(data, "root", ["protocol", "service", "operations"])
  const s = object(root.service, "service", ["title", "description", "profile", "provider", "credential", "sandbox"])
  const credential = object(s.credential, "service.credential", ["variable", "json_variable"])
  const sandbox = object(s.sandbox, "service.sandbox", ["image", "binary"])
  if (s.profile !== "pirlo-web-login" || credential.variable === credential.json_variable)
    throw new Invalid("protocol", "requires the website login profile")
  const raw = object(root.operations, "operations", [], Object.keys(root.operations ?? {}))
  const ids = Object.keys(raw)
  if (ids.length < 1 || ids.length > 8) throw new Invalid("operations", "must define 1 to 8 operations")
  const operations: Record<string, OperationSpec> = Object.create(null)
  for (const id of ids) {
    const field = "operations." + id
    text(id, field, /^[a-z][a-z0-9_]{0,31}$/)
    const op = object(raw[id], field, ["title", "description", "allow", "max_seconds"])
    if (!Array.isArray(op.allow) || op.allow.length < 1 || new Set(op.allow).size !== op.allow.length)
      throw new Invalid(field + ".allow", "must list each method once")
    const routes = op.allow.map((r, i) => {
      const method = /^(GET|HEAD|OPTIONS|POST|PUT|PATCH|DELETE) \/\*\*$/.exec(String(r))?.[1]
      if (!method) throw new Invalid(`${field}.allow[${i}]`, "must be METHOD /**")
      return { method, path: "/**" }
    })
    operations[id] = { title: text(op.title, field + ".title", /^[^\p{C}]{1,60}$/u),
      description: text(op.description, field + ".description", /^[^\p{C}]{1,300}$/u), routes, inputs: [],
      maxSeconds: integer(op.max_seconds, field + ".max_seconds", 1, WEB_SECONDS) }
  }
  return {
    title: text(s.title, "service.title", /^[^\p{C}]{1,60}$/u),
    description: text(s.description, "service.description", /^[^\p{C}]{10,200}$/u),
    profile: text(s.profile, "service.profile", name), provider: text(s.provider, "service.provider", name),
    variable: text(credential.variable, "service.credential.variable", variable), header: "",
    web: { jsonVariable: text(credential.json_variable, "service.credential.json_variable", variable) },
    vault: { hosts: "website", ports: [], fields: {}, test: { method: "GET", path: "/" }, expect: 200 },
    image: pinnedImage(sandbox.image), binary: text(sandbox.binary, "service.sandbox.binary", /^(\/[A-Za-z0-9._-]+)+$/),
    inputs: Object.create(null), operations,
  }
}

function checkUsed(inputs: Record<string, InputSpec>, operations: Record<string, OperationSpec>) {
  for (const key of Object.keys(inputs))
    if (!Object.values(operations).some(op => op.inputs.includes(key))) throw new Invalid("inputs." + key, "is not used by any operation")
  return inputs
}

// One request's value for an input: one value, a list of values to try, or ANY when the agent must find it.
export type RequestValue = string | string[]
export const ANY = "*"
// Any value fills one path segment of at least one character, never a slash. A bare * also matches an empty
// segment in OpenShell's glob, so it is never used (lab S2.5). Request values never contain glob characters.
const ANY_SEGMENT = "?*"
export const LIST_MAX = 20
export const ROUTES_MAX = 64

// The routes one request opens: placeholders filled, and routes needing an optional input it left out dropped.
// A list opens one exact route per value; ANY opens one path segment. Values must already be checked.
// Throws when no route remains or the list would open too many routes.
export function requestRoutes(op: OperationSpec, inputs: Record<string, InputSpec>, values: Record<string, RequestValue>,
                              fields: Record<string, string>) {
  const routes = usableRoutes(op, values).flatMap(r => {
    let paths = [r.path]
    for (const [k, v] of Object.entries(values)) {
      if (!r.path.includes(`{${k}}`)) continue
      const each = v === ANY ? [ANY_SEGMENT] : Array.isArray(v) ? v : [v]
      paths = paths.flatMap(p => each.map(one => fill(p, { [k]: one }, true)))
    }
    return paths.map(p => ({ method: r.method, path: fill(p, fields) }))
  })
  if (routes.length > ROUTES_MAX) throw new Error("Too many routes for these inputs")
  return routes
}

export function usableRoutes(op: OperationSpec, values: Record<string, unknown>) {
  const routes = op.routes.filter(r => op.inputs.every(k => Object.hasOwn(values, k) || !r.path.includes(`{${k}}`)))
  if (!routes.length) throw new Error("No route for these inputs")
  return routes
}
