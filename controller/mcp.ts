import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { Failure } from "./store.ts"
import type { Scheme } from "./service.ts"

type Scalar = string | boolean | number
export interface ToolRule {
  tool: string
  fingerprint: string
  // Every named argument is required. No other arguments may be sent.
  arguments: Record<string, Scalar[]>
}

function dictionary(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

export function parseToolRule(value: unknown, sensitive: (s: string) => boolean): ToolRule {
  const bad = new Error("Invalid MCP tool or argument constraints")
  if (!dictionary(value) || Object.keys(value).sort().join(",") !== "arguments,fingerprint,tool"
      || typeof value.tool !== "string" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(value.tool)
      || sensitive(value.tool) || typeof value.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(value.fingerprint)
      || !dictionary(value.arguments) || Object.keys(value.arguments).length > 16) throw bad
  const args: ToolRule["arguments"] = Object.create(null)
  for (const [key, choices] of Object.entries(value.arguments).sort(([a],[b]) => a < b ? -1 : 1)) {
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(key) || sensitive(key) || ["constructor","prototype"].includes(key)
        || !Array.isArray(choices) || !choices.length || choices.length > 32
        || !choices.every(v => typeof v === "boolean" || Number.isSafeInteger(v)
          || (typeof v === "string" && /^[^\p{C}]{1,128}$/u.test(v) && !sensitive(v)))) throw bad
    args[key] = choices
  }
  const rule = { tool: value.tool, fingerprint: value.fingerprint, arguments: args }
  if (JSON.stringify(rule).length > 3000) throw bad
  return rule
}

// Rule changes create a new operation. A prior Automatic rule cannot silently expand.
export function operationId(rule: ToolRule) {
  return "mcp_" + createHash("sha256").update(JSON.stringify(rule)).digest("hex").slice(0, 24)
}

export function authorize(rule: ToolRule, input: unknown) {
  if (!dictionary(input) || Object.keys(input).length !== Object.keys(rule.arguments).length) throw new Failure(403)
  const args: Record<string, Scalar> = Object.create(null)
  for (const [key, choices] of Object.entries(rule.arguments)) {
    const v = input[key] as Scalar
    if (!Object.hasOwn(input, key) || !choices.includes(v)) throw new Failure(403)
    args[key] = v
  }
  return args
}

export function mcpRules(tool?: string) {
  const methods = ["initialize", "notifications/initialized", "tools/list"]
  return [...methods.map(method => ({ allow: { method } })),
    ...(tool ? [{ allow: { method: "tools/call", tool: { any: [tool] } } }] : [])]
}

const program = readFileSync(new URL("./mcp_client.py", import.meta.url), "utf8")
export function mcpProgram(target: {host:string, port:number, path:string, header:string, scheme?:Scheme, variable:string},
    rules: ToolRule[], args?: Record<string, Scalar>) {
  // Never interpolate remote data, argument values or identifiers into Python syntax.
  const data = Buffer.from(JSON.stringify({ ...target, rules, args })).toString("base64")
  return program + "\nrun('" + data + "')"
}
