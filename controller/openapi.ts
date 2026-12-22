import { createHash } from "node:crypto"
import { isIPv4 } from "node:net"
import { parse, stringify } from "yaml"
import { BEARER, loadService, secretLike, type FieldFormat, type Scheme } from "./service.ts"

// Deterministic import of an owner-uploaded OpenAPI 3.0 or 3.1 description.
//
// The description is untrusted data. Pirlo reads only the OpenAPI version, path templates, methods,
// parameter names and locations, simple parameter types, security requirements and server URLs as
// suggestions. It ignores every description, summary, title, operationId, example and extension,
// and never follows a reference outside the document. Nothing in the description can choose the
// OpenShell profile, the credential, the header, the sandbox image or binary, or the destination:
// those come from TRUSTED below and from what the owner types and confirms. It can show that an
// operation takes one of the two kinds of key in WAYS; which one is used is the owner's choice. The
// result is an ordinary operations file, validated by the same loader as a hand-written one.

// The OpenShell provider profile for an API key (services/openapi/profile.yaml). OpenShell 0.1.12
// puts the key in this header as the whole header value (spike S1.3, S2.1), so a description must
// ask for exactly that: an apiKey security scheme in the X-API-Key header.
export const TRUSTED = {
  profile: "pirlo-openapi",
  variable: "OPENAPI_API_KEY",
  header: "X-API-Key",
  image: "python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016",
  binary: "/usr/local/bin/python3.12",
  profileFile: "services/openapi/profile.yaml",
} as const

// How the owner's key is sent: whole in X-API-Key, or as a bearer token in Authorization.
export type Way = "api_key" | "bearer"
export const WAYS: Record<Way, { profile: string, variable: string, header: string, scheme?: Scheme, profileFile: string }> = {
  api_key: TRUSTED,
  bearer: { ...BEARER, profileFile: "services/bearer/profile.yaml" },
}
const isWay = (value: unknown): value is Way => typeof value === "string" && Object.hasOwn(WAYS, value)

// Characters, not bytes. A body carrying the text as JSON stays well under SPEC_BODY_LIMIT.
export const SPEC_LIMIT = 1_048_576
export const SPEC_BODY_LIMIT = SPEC_LIMIT * 6 + 8192
const MAX_CANDIDATES = 512
const MAX_SELECTED = 32
const METHODS = ["get", "head", "post", "put", "patch", "delete"]
const OTHER_METHODS = ["options", "trace"]
const OVERRIDES = ["x-http-method-override", "x-http-method", "x-method-override", "_method"]
export const GRANT_SECONDS = [30, 60, 120, 300]

const hostname = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/
const segment = /^[A-Za-z0-9._~-]+$/
// What the console may display from the description: method, path and parameter names only.
const displayable = /^[\x21-\x7e]{1,200}$/
const paramName = /^[A-Za-z0-9._-]{1,64}$/
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

// A whole-document refusal. The code is Pirlo's own word, never text from the description.
export class Refused extends Error {
  code: string
  constructor(code: string, detail?: string) {
    super("OpenAPI import refused: " + code + (detail ? " (" + detail + ")" : ""))
    this.code = code
  }
}

export interface Field { name: string, param: string, format: FieldFormat, min: number, max: number }
export interface Note { code: string, names?: string[] }
export interface Candidate {
  key: string, method: string, path: string | null, id?: string, writes: boolean, fields: Field[],
  notes: Note[], blocked?: string, testable: boolean,
}
export interface Preview {
  digest: string, version: string, servers: Array<{ url: string }>, serverNotes: string[],
  // `use`: how the key would be sent. `supported`: the description asks for exactly that somewhere.
  auth: { use: Way, supported: boolean, header: string }, candidates: Candidate[], counts: { total: number, importable: number },
}

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => !!v && typeof v === "object" && !Array.isArray(v)
const own = (v: unknown, key: string) => isObject(v) && Object.hasOwn(v, key) ? v[key] : undefined
const keys = (v: unknown) => isObject(v) ? Object.keys(v).sort() : []

// Resolve a local reference ("#/components/…") inside the document. External references are never
// fetched: they come back as `external`, and whatever used them is refused.
function resolve(doc: Json, value: unknown, depth = 0): { value?: unknown, external?: true, broken?: true } {
  const ref = own(value, "$ref")
  if (ref === undefined) return { value }
  if (typeof ref !== "string") return { broken: true }
  if (!ref.startsWith("#/")) return { external: true }
  if (depth >= 8) return { broken: true }
  let target: unknown = doc
  for (const raw of ref.slice(2).split("/")) {
    let part: string
    try {
      part = decodeURIComponent(raw).replaceAll("~1", "/").replaceAll("~0", "~")
    } catch {
      return { broken: true }
    }
    if (!isObject(target) && !Array.isArray(target)) return { broken: true }
    if (!Object.hasOwn(target as object, part)) return { broken: true }
    target = (target as Json)[part]
  }
  return resolve(doc, target, depth + 1)
}

// The description's security schemes, as Pirlo sees them.
function schemes(doc: Json) {
  const found = new Map<string, string>()
  const raw = own(own(doc, "components"), "securitySchemes")
  for (const name of keys(raw)) {
    const r = resolve(doc, own(raw, name))
    const s = r.value
    let kind = r.external ? "external_ref" : "unknown"
    if (isObject(s)) {
      const type = own(s, "type"), place = own(s, "in"), header = own(s, "name"), scheme = own(s, "scheme")
      if (type === "apiKey" && place === "header" && typeof header === "string"
          && header.toLowerCase() === TRUSTED.header.toLowerCase()) kind = "api_key"
      else if (type === "apiKey" && place === "header") kind = "apikey_other_header"
      else if (type === "apiKey" && (place === "query" || place === "cookie")) kind = "apikey_" + place
      else if (type === "http" && typeof scheme === "string" && ["bearer", "basic"].includes(scheme.toLowerCase()))
        kind = "http_" + scheme.toLowerCase()
      else if (type === "http") kind = "http_other"
      else if (type === "oauth2" || type === "openIdConnect" || type === "mutualTLS") kind = String(type).toLowerCase()
    }
    found.set(name, kind)
  }
  return found
}

// Supported: the one kind of key the chosen trusted profile supplies. Everything else keeps its name.
const asks: Record<string, Way | undefined> = { api_key: "api_key", http_bearer: "bearer" }
const usable = (found: Map<string, string>, way: Way) =>
  new Map([...found].map(([name, kind]) => [name, asks[kind] === way ? "supported" : kind]))

// A starting point for the owner, who sees it and can change it: a bearer token only when the
// description declares that and no X-API-Key.
const suggested = (found: Map<string, string>): Way => {
  const kinds = [...found.values()]
  return kinds.includes("http_bearer") && !kinds.includes("api_key") ? "bearer" : "api_key"
}

// Whether a request can carry the key the trusted profile injects. Undeclared security means none.
function security(requirement: unknown, found: Map<string, string>): { ok: boolean, note?: string, kinds?: string[] } {
  if (requirement === undefined || (Array.isArray(requirement) && requirement.length === 0))
    return { ok: true, note: "no_auth" }
  if (!Array.isArray(requirement)) return { ok: false, kinds: ["invalid"] }
  const kinds = new Set<string>()
  let optional = false
  for (const alternative of requirement) {
    if (!isObject(alternative)) return { ok: false, kinds: ["invalid"] }
    const names = Object.keys(alternative)
    if (!names.length) optional = true
    // Several schemes in one alternative must all be sent. Pirlo can supply only its one header.
    if (names.length === 1 && found.get(names[0]) === "supported") return { ok: true }
    for (const name of names) kinds.add(found.get(name) ?? "undefined_scheme")
    if (names.length > 1) kinds.add("combined")
  }
  if (optional) return { ok: true, note: "auth_optional" }
  return { ok: false, kinds: [...kinds].sort() }
}

// camelCase and kebab-case parameter names become field names the operations file accepts.
export function fieldName(param: string) {
  const name = param.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase()
    .replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "")
  return /^[a-z][a-z0-9_]{0,31}$/.test(name) ? name : undefined
}

const clamp = (value: unknown, low: number, high: number, fallback: number) =>
  typeof value === "number" && Number.isInteger(value) ? Math.min(high, Math.max(low, value)) : fallback

// A format the owner can change. Pirlo only guesses from the declared type.
function guess(doc: Json, parameter: Json | undefined): Omit<Field, "name" | "param"> {
  const schema = resolve(doc, own(parameter, "schema")).value
  const type = own(schema, "type"), format = own(schema, "format")
  if (type === "integer" || (Array.isArray(type) && type.includes("integer"))) return { format: "digits", min: 1, max: 20 }
  if (format === "uuid") return { format: "uuid", min: 36, max: 36 }
  const min = clamp(own(schema, "minLength"), 1, 64, 1)
  return { format: "slug", min, max: clamp(own(schema, "maxLength"), min, 64, 64) }
}

export const formatLimits = (format: FieldFormat, guessed?: Field) =>
  format === "uuid" ? { min: 36, max: 36 } : guessed?.format === format ? { min: guessed.min, max: guessed.max }
    : format === "digits" ? { min: 1, max: 20 } : { min: 1, max: 64 }

function document(text: unknown) {
  if (typeof text !== "string" || !text.trim()) throw new Refused("empty")
  if (text.length > SPEC_LIMIT) throw new Refused("too_large")
  let doc: unknown
  try {
    // JSON is YAML. No aliases, no duplicate keys, no custom tags.
    doc = parse(text, { schema: "core", uniqueKeys: true, maxAliasCount: 0, strict: true, prettyErrors: false })
  } catch {
    throw new Refused("syntax")
  }
  if (!isObject(doc)) throw new Refused("not_openapi")
  const version = own(doc, "openapi")
  if (typeof version !== "string" || !/^3\.[01]\.\d{1,3}$/.test(version))
    throw new Refused(own(doc, "swagger") !== undefined ? "swagger2" : "not_openapi")
  if (!isObject(own(doc, "paths"))) throw new Refused("no_paths")
  return { doc, version, digest: sha256(text) }
}

// Parameters that apply to one operation: the path item's, overridden by the operation's own.
function parameters(doc: Json, item: Json, op: Json): { blocked?: string, merged?: Json[] } {
  const merged = new Map<string, Json>()
  for (const list of [own(item, "parameters"), own(op, "parameters")]) {
    if (list === undefined) continue
    if (!Array.isArray(list)) return { blocked: "parameters_invalid" }
    for (const raw of list) {
      const r = resolve(doc, raw)
      if (r.external) return { blocked: "external_ref" }
      const p = r.value
      const name = own(p, "name"), place = own(p, "in")
      if (r.broken || typeof name !== "string" || !["path", "query", "header", "cookie"].includes(String(place)))
        return { blocked: "parameters_invalid" }
      merged.set(place + "\n" + (place === "header" ? name.toLowerCase() : name), p as Json)
    }
  }
  return { merged: [...merged.values()] }
}

function names(list: Json[], place: string) {
  const all = list.filter(p => own(p, "in") === place).map(p => String(own(p, "name")))
  return all.filter(n => paramName.test(n)).sort()
}

function candidate(doc: Json, found: Map<string, string>, sent: string, path: string, item: Json, method: string): Candidate {
  const key = method.toUpperCase() + " " + path
  const shown = displayable.test(path) ? path : null
  const base: Candidate = { key, method: method.toUpperCase(), path: shown, writes: !["get", "head"].includes(method),
    fields: [], notes: [], testable: false }
  const blocked = (reason: string, extra: Partial<Candidate> = {}) => ({ ...base, ...extra, blocked: reason })
  if (OTHER_METHODS.includes(method)) return blocked("method_unsupported")
  if (!shown) return blocked("path_chars")
  const opRef = resolve(doc, own(item, method))
  if (opRef.external) return blocked("external_ref")
  const op = opRef.value
  if (!isObject(op) || opRef.broken) return blocked("operation_invalid")
  if (own(op, "servers") !== undefined || own(item, "servers") !== undefined) return blocked("own_server")
  // Exact paths only: every segment is literal or one whole {parameter}.
  if (!path.startsWith("/") || path.length > 400) return blocked("path_chars")
  const fields: Field[] = []
  const params = parameters(doc, item, op)
  if (params.blocked) return blocked(params.blocked)
  const list = params.merged!
  for (const s of path.split("/").slice(1)) {
    const whole = /^\{([^{}]+)\}$/.exec(s)
    if (whole) {
      const name = fieldName(whole[1])
      if (!paramName.test(whole[1]) || !name) return blocked("param_name")
      if (fields.some(f => f.name === name)) return blocked("param_repeat")
      const declared = list.find(p => own(p, "in") === "path" && own(p, "name") === whole[1])
      fields.push({ name, param: whole[1], ...guess(doc, declared) })
    } else if (!s) return blocked("empty_segment")
    else if (s.includes("{") || s.includes("}")) return blocked("partial_param")
    else if (!segment.test(s) || s === "." || s === "..") return blocked("path_chars")
  }
  if (secretLike(path)) return blocked("path_secret_like")
  // A declared override can turn an allowed route into another action. OpenShell matches only the
  // method and path (spike S2.4).
  if (list.some(p => ["header", "query"].includes(String(own(p, "in")))
      && OVERRIDES.includes(String(own(p, "name")).toLowerCase()))) return blocked("method_override", { fields })
  const auth = security(Object.hasOwn(op, "security") ? own(op, "security") : own(doc, "security"), found)
  if (!auth.ok) return blocked("auth_unsupported", { fields, notes: [{ code: "auth", names: auth.kinds }] })
  const notes: Note[] = []
  if (auth.note) notes.push({ code: auth.note })
  const query = names(list, "query")
  if (query.length) notes.push({ code: "query_passthrough", names: query })
  const headers = names(list, "header").filter(n => n.toLowerCase() !== sent.toLowerCase())
  if (headers.length) notes.push({ code: "header_passthrough", names: headers })
  const cookies = names(list, "cookie")
  if (cookies.length) notes.push({ code: "cookie_passthrough", names: cookies })
  if (own(op, "requestBody") !== undefined) notes.push({ code: "body_passthrough" })
  if (fields.some(f => f.format === "slug")) notes.push({ code: "format_guessed" })
  return { ...base, fields, notes, testable: method === "get" && !fields.length }
}

// Operation ids come from the method and path only, never from the description's operationId.
function operationId(c: Candidate, used: Set<string>) {
  const words = [c.method.toLowerCase(), ...c.path!.split("/").slice(1).map(s => {
    const whole = /^\{([^{}]+)\}$/.exec(s)
    return whole ? fieldName(whole[1])! : s.toLowerCase()
  })]
  let id = words.join("_").replace(/[^a-z0-9_]+/g, "_").replace(/_+/g, "_").replace(/_+$/, "")
  if (id.length > 32 || used.has(id)) id = id.slice(0, 26).replace(/_+$/, "") + "_" + sha256(c.key).slice(0, 5)
  if (used.has(id)) return undefined
  used.add(id)
  return id
}

export function preview(text: unknown, way?: unknown): Preview {
  if (way !== undefined && !isWay(way)) throw new Refused("selection")
  const { doc, version, digest } = document(text)
  const declared = schemes(doc)
  const use = way ?? suggested(declared)
  const found = usable(declared, use), sent = WAYS[use].header
  const paths = own(doc, "paths") as Json
  const candidates: Candidate[] = []
  for (const path of Object.keys(paths).sort()) {
    const r = resolve(doc, paths[path])
    const item = r.value
    const methods = keys(item).filter(m => [...METHODS, ...OTHER_METHODS].includes(m))
      .sort((a, b) => [...METHODS, ...OTHER_METHODS].indexOf(a) - [...METHODS, ...OTHER_METHODS].indexOf(b))
    if (r.external || r.broken || !isObject(item)) {
      candidates.push({ key: "* " + path, method: "*", path: displayable.test(path) ? path : null, writes: false,
        fields: [], notes: [], testable: false, blocked: r.external ? "external_ref" : "operation_invalid" })
      continue
    }
    for (const method of methods) candidates.push(candidate(doc, found, sent, path, item, method))
    if (candidates.length > MAX_CANDIDATES) throw new Refused("too_many_operations")
  }
  const used = new Set<string>()
  for (const c of candidates) {
    if (c.blocked) continue
    const id = operationId(c, used)
    if (id) c.id = id
    else c.blocked = "id_collision"
  }
  // Server URLs are suggestions for the owner to confirm, never a destination by themselves.
  const servers: Array<{ url: string }> = [], serverNotes = new Set<string>()
  const list = own(doc, "servers")
  for (const raw of Array.isArray(list) ? list : []) {
    const url = own(raw, "url")
    if (typeof url !== "string" || !displayable.test(url)) serverNotes.add("server_hidden")
    else if (url.includes("{")) serverNotes.add("server_variables")
    else if (!url.startsWith("https://")) serverNotes.add(url.startsWith("http://") ? "server_http" : "server_relative")
    else if (servers.length < 8) servers.push({ url })
  }
  if (!Array.isArray(list) || !list.length) serverNotes.add("no_servers")
  return { digest, version, servers, serverNotes: [...serverNotes].sort(),
    auth: { use, supported: [...found.values()].includes("supported"), header: sent },
    candidates, counts: { total: candidates.length, importable: candidates.filter(c => !c.blocked).length } }
}

// The owner's confirmed destination. HTTPS only, with a host name or one RFC 1918 address.
export function destination(value: unknown) {
  if (typeof value !== "string" || value.length > 300 || /\s/.test(value)) throw new Refused("destination")
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Refused("destination")
  }
  if (url.protocol !== "https:") throw new Refused("destination_https")
  if (url.username || url.password || url.search || url.hash || value.includes("?") || value.includes("#"))
    throw new Refused("destination")
  const host = url.hostname
  if (host.startsWith("[")) throw new Refused("destination_host")
  if (isIPv4(host)) {
    const [a, b] = host.split(".").map(Number)
    if (!(a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) throw new Refused("destination_host")
  } else if (!hostname.test(host) || !host.includes(".") || /(^|\.)(localhost|internal|local)$/.test(host))
    throw new Refused("destination_host")
  const port = url.port ? Number(url.port) : 443
  if (port !== 443 && (port < 1024 || port > 65535)) throw new Refused("destination_port")
  const basePath = url.pathname.replace(/\/+$/, "")
  if (basePath.includes("%") || basePath.length > 200
      || !basePath.split("/").slice(1).every(s => segment.test(s) && s !== "." && s !== ".."))
    throw new Refused("destination_path")
  return { host, port, basePath, privateAddress: isIPv4(host) }
}

function shorten(text: string, limit: number) {
  return text.length <= limit ? text : text.slice(0, limit - 1) + "…"
}

// What the owner selected on the phone. Anything else in the body is refused.
export interface Selection {
  spec: string, title: string, base: string, operations: string[], test: string,
  fields?: Record<string, string>, seconds: number, auth: Way,
}

export function selection(data: unknown): Selection {
  const allowed = ["spec", "title", "base", "operations", "test", "fields", "seconds", "auth"]
  if (!isObject(data) || Object.keys(data).some(k => !allowed.includes(k))) throw new Refused("selection")
  // Without a choice the key is an API key, never what the description suggests.
  const { spec, title, base, operations, test, fields, seconds, auth = "api_key" } = data
  if (!isWay(auth)) throw new Refused("selection")
  if (typeof spec !== "string" || typeof base !== "string" || typeof test !== "string") throw new Refused("selection")
  if (typeof title !== "string" || !/^[^\p{C}]{1,60}$/u.test(title) || !title.trim() || secretLike(title))
    throw new Refused("title")
  if (!Array.isArray(operations) || operations.length < 1 || operations.length > MAX_SELECTED
      || operations.some(o => typeof o !== "string") || new Set(operations).size !== operations.length)
    throw new Refused("selection")
  if (fields !== undefined && (!isObject(fields) || Object.values(fields).some(f => typeof f !== "string")))
    throw new Refused("selection")
  if (typeof seconds !== "number" || !GRANT_SECONDS.includes(seconds)) throw new Refused("seconds")
  return { spec, title: title.trim(), base, operations: [...operations as string[]].sort(), test,
    fields: fields as Record<string, string> | undefined, seconds, auth }
}

// The operations file Pirlo writes for the selection, and the revision the owner confirms.
export function plan(data: unknown) {
  const s = selection(data)
  const p = preview(s.spec, s.auth)
  const way = WAYS[s.auth]
  const target = destination(s.base)
  const byKey = new Map(p.candidates.map(c => [c.key, c]))
  const chosen = s.operations.map(key => {
    const c = byKey.get(key)
    if (!c || c.blocked || !c.id) throw new Refused("selection")
    return c
  })
  const probe = byKey.get(s.test)
  if (!probe || probe.blocked || !probe.testable) throw new Refused("test")
  // Fields are shared by every operation that names them. The first selected operation's guess wins
  // unless the owner picks a format.
  const fields = new Map<string, Field>()
  const conflicts = new Set<string>()
  for (const c of chosen) for (const f of c.fields) {
    const seen = fields.get(f.name)
    if (!seen) fields.set(f.name, f)
    else if (seen.format !== f.format) conflicts.add(f.name)
  }
  for (const name of Object.keys(s.fields ?? {}))
    if (!fields.has(name) || !["hex", "slug", "digits", "uuid"].includes(s.fields![name])) throw new Refused("fields")
  const finalFields = Object.fromEntries([...fields.values()].sort((a, b) => a.name.localeCompare(b.name)).map(f => {
    const format = (s.fields?.[f.name] ?? f.format) as FieldFormat
    return [f.name, { title: f.param, format, ...formatLimits(format, f) }]
  }))
  const id = "api-" + sha256(JSON.stringify([p.digest, target, s.operations, s.test, finalFields, s.title, s.seconds,
    // An API key import keeps the id it always had.
    ...(s.auth === "api_key" ? [] : [s.auth])])).slice(0, 8)
  // Placeholders take the field names the owner fills in on the Vault form.
  const route = (c: Candidate) => target.basePath + c.path!.replace(/\{([^{}]+)\}/g, (_, param: string) =>
    "{" + c.fields.find(f => f.param === param)!.name + "}")
  const operations = Object.fromEntries(chosen.map(c => {
    const notes = c.notes.map(n => n.code)
    const passes = notes.some(n => n.endsWith("_passthrough"))
    const action = c.writes ? "Can change data through" : "Reads through"
    const description = shorten(`${action} ${c.method} ${route(c)} on ${target.host}. Imported from an OpenAPI `
      + `description; Pirlo wrote this text.${passes ? " Query, header and body content pass through unchecked." : ""}`, 300)
    return [c.id!, { title: shorten(`${c.method} ${route(c)}`, 60), description, allow: [`${c.method} ${route(c)}`],
      max_seconds: s.seconds }]
  }))
  const file = {
    // The description file's own text is untrusted, so the agent-facing description is Pirlo's.
    service: { title: s.title, description: `An API at ${target.host}, added by the owner from an OpenAPI description.`,
      profile: way.profile, provider: id,
      credential: { variable: way.variable, header: way.header, ...(way.scheme ? { scheme: way.scheme } : {}) },
      sandbox: { image: TRUSTED.image, binary: TRUSTED.binary } },
    vault: { destination: { hosts: [target.host], ports: [target.port] }, fields: finalFields,
      test: { route: `GET ${route(probe)}`, expect: 200 } },
    operations,
  }
  const source = "# Generated by Pirlo from an owner-confirmed OpenAPI import. Do not edit.\n"
    + `# Description sha256 ${p.digest}\n` + stringify(file, { lineWidth: 0 })
  // The same strict loader as a hand-written file: exact routes, no secret-shaped values.
  let service
  try {
    service = loadService(source)
  } catch (error) {
    // The loader's message names a field, never a value.
    throw new Refused("generated_invalid", (error as Error).message)
  }
  const warnings = new Set<string>(["undeclared_behaviour"])
  if (!p.servers.some(x => {
    try {
      const d = destination(x.url)
      return d.host === target.host && d.port === target.port && d.basePath === target.basePath
    } catch {
      return false
    }
  })) warnings.add("destination_unlisted")
  if (conflicts.size) warnings.add("field_conflict")
  if (chosen.some(c => c.writes)) warnings.add("writes")
  if (target.privateAddress) warnings.add("private_address")
  return {
    revision: sha256(source), id, source, service, spec: p.digest, selection: s,
    view: {
      id, title: s.title, profile: way.profile, header: way.header, variable: way.variable, auth: s.auth,
      destination: target, maxSeconds: s.seconds, warnings: [...warnings].sort(),
      test: { method: "GET", route: route(probe) },
      fields: Object.entries(finalFields).map(([name, f]) => ({ name, ...f })),
      operations: chosen.map(c => ({ id: c.id!, key: c.key, method: c.method, route: route(c), writes: c.writes,
        title: operations[c.id!].title, notes: c.notes })),
    },
  }
}
