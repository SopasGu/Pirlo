import { parse } from "yaml"

export interface Route { method: string, path: string }
export interface OperationSpec { title: string, description: string, routes: Route[], maxSeconds: number }
export interface Service {
  title: string, profile: string, provider: string, variable: string, header: string,
  host: string, port: number, image: string, binary: string,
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

function route(value: unknown, field: string, params: Record<string, string>): Route {
  if (typeof value !== "string") throw new Invalid(field, "must be METHOD /path")
  const match = /^(GET|HEAD|POST|PUT|PATCH|DELETE) (\/\S*)$/.exec(value)
  if (!match) throw new Invalid(field, "must be METHOD /path")
  const [, method, template] = match
  const path = template.replace(/\{([a-z][a-z0-9_]*)\}/g, (_, key: string) => {
    if (!Object.hasOwn(params, key)) throw new Invalid(field, `uses an undefined parameter {${key}}`)
    return params[key]
  })
  // Exact paths only: no wildcards, encodings, empty or dot segments, so the
  // owner approves the same route OpenShell matches and the service receives.
  const segments = path.split("/").slice(1)
  if (!segments.every(s => segment.test(s) && s !== "." && s !== ".."))
    throw new Invalid(field, "must be an exact path without wildcards, encoding or dot segments")
  text(path, field, /^\/\S{0,400}$/)
  return { method, path }
}

export function loadService(source: string): Service {
  let data: unknown
  try {
    data = parse(source, { schema: "core", uniqueKeys: true, maxAliasCount: 0, strict: true, prettyErrors: false })
  } catch {
    throw new Invalid("file", "is not valid YAML")
  }
  const root = object(data, "root", ["service", "operations"], ["params"])
  const s = object(root.service, "service", ["title", "profile", "provider", "credential", "endpoint", "sandbox"])
  const credential = object(s.credential, "service.credential", ["variable", "header"])
  const endpoint = object(s.endpoint, "service.endpoint", ["host", "port"])
  const sandbox = object(s.sandbox, "service.sandbox", ["image", "binary"])
  const rawParams = root.params === undefined ? {} : object(root.params, "params", [], Object.keys(root.params ?? {}))
  const params: Record<string, string> = {}
  for (const [key, value] of Object.entries(rawParams)) {
    text(key, "params", /^[a-z][a-z0-9_]{0,31}$/)
    params[key] = text(value, "params." + key, /^[A-Za-z0-9._~-]{1,64}$/)
  }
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
    const op = object(rawOperations[id], field, ["title", "description", "allow", "max_seconds"])
    if (!Array.isArray(op.allow) || op.allow.length < 1 || op.allow.length > 16)
      throw new Invalid(field + ".allow", "must list 1 to 16 routes")
    const routes = op.allow.map((r, i) => route(r, `${field}.allow[${i}]`, params))
    if (new Set(routes.map(r => r.method + " " + r.path)).size !== routes.length)
      throw new Invalid(field + ".allow", "repeats a route")
    operations[id] = {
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
    host: text(endpoint.host, "service.endpoint.host", /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/),
    port: integer(endpoint.port, "service.endpoint.port", 1, 65535),
    image, binary: text(sandbox.binary, "service.sandbox.binary", /^(\/[A-Za-z0-9._-]+)+$/),
    operations,
  }
}
