import { Failure } from "./store.ts"
import type { Policy } from "./catalog.ts"
import type { Route } from "./service.ts"

// Website logins: a website, a user name and a password. Pirlo signs in; the agent gets a browser that
// is already signed in. This file holds what a login is and the two policies its sandbox goes through.

// Everything about a login except its password. The user name is not a secret: the owner sees it, and
// Pirlo types it into the page as it is.
export interface WebLogin {
  title: string,
  // Where the agent's browser opens, and where Pirlo signs in. Always https.
  start: string, signin: string, user: string,
  // Every host the browser may reach, as host or host:port. `passwordHosts` are the only ones where
  // OpenShell may put the password into a form.
  hosts: string[], passwordHosts: string[],
}

export const HOSTS_MAX = 24
const DOMAIN = /^(?=.{4,253}(:|$))([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9](:[1-9][0-9]{0,4})?$/

// A host name with a dot, and a port only when it is not 443: the form the browser reports.
export function webHost(value: unknown): value is string {
  if (typeof value !== "string" || !DOMAIN.test(value)) return false
  const port = value.split(":")[1]
  return port === undefined || (Number(port) <= 65535 && port !== "443")
}

export const hostPort = (host: string) => {
  const [name, port] = host.split(":")
  return { host: name, port: port ? Number(port) : 443 }
}

function address(value: unknown, what: string) {
  let url: URL
  try {
    url = new URL(String(value))
  } catch {
    throw new Failure(400, `${what} is not a web address.`)
  }
  if (typeof value !== "string" || value.length > 1000) throw new Failure(400, `${what} is not a web address.`)
  if (url.protocol !== "https:") throw new Failure(400, `${what} must start with https://.`)
  if (url.username || url.password) throw new Failure(400, `${what} must not contain a user name or password.`)
  if (!webHost(url.host)) throw new Failure(400, `${what} needs a website name, such as www.example.com.`)
  url.hash = ""
  return url
}

const line = (value: unknown, max: number) => typeof value === "string" && value.trim() === value
  && value.length >= 1 && value.length <= max && !/[\p{C}]/u.test(value)

// What the owner entered, checked and put in one shape. Reasons say which field and never echo it.
export function webLogin(data: unknown): WebLogin {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Failure(400)
  const { title, start, signin, user, hosts = [], passwordHosts = [], ...rest } = data as Record<string, unknown>
  if (Object.keys(rest).length) throw new Failure(400)
  const opens = address(start, "The website")
  const signs = signin === undefined || signin === "" ? opens : address(signin, "The sign-in page")
  if (title !== undefined && !line(title, 60)) throw new Failure(400, "The name must be 1 to 60 characters.")
  if (!line(user, 200)) throw new Failure(400, "The user name must be 1 to 200 characters.")
  const list = (value: unknown) => {
    if (!Array.isArray(value) || value.length > HOSTS_MAX || !value.every(webHost)) throw new Failure(400, "A website address in the list is not valid.")
    return value as string[]
  }
  // The password goes to the sign-in page's own host unless the owner named another.
  const secret = list(passwordHosts).length ? [...new Set(list(passwordHosts))] : [signs.host]
  const all = [...new Set([opens.host, signs.host, ...secret, ...list(hosts)])]
  if (all.length > HOSTS_MAX) throw new Failure(400, `A login can use up to ${HOSTS_MAX} websites.`)
  return { title: (title as string | undefined) ?? opens.host, start: opens.href, signin: signs.href, user: user as string,
    hosts: all, passwordHosts: secret }
}

// Passwords are what a person typed: any characters but control characters, which no form can hold.
export function webPassword(value: unknown) {
  if (typeof value !== "string" || !value.length || value.length > 256 || /[\p{Cc}\p{Cs}]/u.test(value))
    throw new Failure(400, "The password must be 1 to 256 characters.")
  return value
}

// OpenShell puts a credential into a JSON body as it is, so JSON sign-ins use a copy escaped for JSON.
export const jsonCopy = (password: string) => JSON.stringify(password).slice(1, -1)

// What Chromium needs to read and write. Set when the sandbox starts; OpenShell fixes it from then on.
const FILES = { include_workdir: true,
  read_only: ["/usr", "/lib", "/etc", "/bin", "/proc", "/dev/urandom", "/app", "/ms-playwright", "/var/log"],
  read_write: ["/tmp", "/dev/null", "/dev/shm"] }

const signinRoutes: Route[] = ["GET", "HEAD", "OPTIONS", "POST"].map(method => ({ method, path: "/**" }))

function sitePolicy(provider: string, binary: string, login: WebLogin, routes: Route[], signin: boolean): Policy {
  return { version: 1, filesystem_policy: FILES, network_policies: { [provider]: {
    endpoints: login.hosts.map(name => ({
      ...hostPort(name), protocol: "rest", enforcement: "enforce", rules: routes.map(allow => ({ allow })),
      // Only while Pirlo signs in, and only where the owner said the password goes.
      ...(signin && login.passwordHosts.includes(name)
        ? { credential_binding: { provider }, request_body_credential_rewrite: true } : {}),
    })), binaries: [{ path: binary }] } } }
}

// While Pirlo signs in: the password is bound to its hosts. No agent code exists in the sandbox yet.
export const signinPolicy = (provider: string, binary: string, login: WebLogin) =>
  sitePolicy(provider, binary, login, signinRoutes, true)
// Once the agent has it: the operation's methods, and no password anywhere.
export const accessPolicy = (provider: string, binary: string, login: WebLogin, routes: Route[]) =>
  sitePolicy(provider, binary, login, routes, false)

export const SIGNIN_RESULTS = ["ok", "password_rejected", "needs_code", "no_form", "unsupported_form", "password_elsewhere",
  "elsewhere", "not_signed_in", "tls", "unreachable", "upstream_error", "setup_failed"] as const
export type SigninResult = { result: typeof SIGNIN_RESULTS[number], refused: string[], host?: string }

// What the sign-in program reported. Host names come from the website's pages, so only real host names
// that are not part of the login yet are kept; the owner decides whether to add them.
export function signinResult(stdout: string, login: WebLogin): SigninResult {
  const line = stdout.split("\n").reverse().find(l => l.startsWith("PIRLO-SIGNIN ")) ?? ""
  try {
    const reply = JSON.parse(line.slice("PIRLO-SIGNIN ".length))
    if (!SIGNIN_RESULTS.includes(reply.result)) throw new Error("Unknown result")
    const refused = (Array.isArray(reply.refused) ? reply.refused : []).filter(webHost)
      .filter((h: string) => !login.hosts.includes(h))
    return { result: reply.result, refused: [...new Set<string>(refused)].slice(0, 20),
      ...(webHost(reply.host) && !login.passwordHosts.includes(reply.host) ? { host: reply.host } : {}) }
  } catch {
    return { result: "setup_failed", refused: [] }
  }
}

// A grant that could not start because Pirlo could not sign in. The login keeps the result for the owner.
export class SigninFailed extends Error {
  name = "SigninFailed"
  outcome: SigninResult
  constructor(outcome: SigninResult) {
    super("Sign-in failed: " + outcome.result)
    this.outcome = outcome
  }
}

// How long the agent's code may run in one go, and the time around it for the browser to start and stop.
export const RUN_SECONDS = 60
