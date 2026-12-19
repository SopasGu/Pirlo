import type { IncomingMessage } from "node:http"
import { lstatSync, realpathSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { Failure } from "./store.ts"

export function ownerConfig(env: NodeJS.ProcessEnv) {
  const { PIRLO_OWNER_SOCKET: socket, PIRLO_OWNER_LOGIN: login, PIRLO_OWNER_ORIGIN: origin } = env
  if ([socket, login, origin].every(v => v === undefined)) return
  if (!socket || !login || !origin || env.PIRLO_OWNER_TOKEN !== undefined)
    throw new Error("Configure either a lab token or the complete Serve owner configuration")
  if (!/^[\x21-\x7e]+$/.test(login) || login.includes(",")) throw new Error("Expected a single ASCII Serve login")
  return { ...listener(socket, origin), login }
}

function listener(socket: string, origin: string) {
  const url = new URL(origin)
  if (url.protocol !== "https:" || url.origin !== origin) throw new Error("Expected a canonical HTTPS origin")
  const directory = dirname(socket)
  const stat = lstatSync(directory)
  if (!isAbsolute(socket) || !stat.isDirectory() || realpathSync(directory) !== directory ||
      stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw new Error("The owner socket needs a private controller-owned directory")
  return { socket, origin, host: url.host }
}

// The desktop key page: a second Serve origin for the same owner, on its own socket. It can only
// see which device the phone is adding and send that device's key once.
export function dropConfig(env: NodeJS.ProcessEnv, owner?: OwnerConfig) {
  const { PIRLO_DROP_SOCKET: socket, PIRLO_DROP_ORIGIN: origin } = env
  if (socket === undefined && origin === undefined) return
  if (!socket || !origin || !owner) throw new Error("The key page needs its socket, its origin and the Serve owner configuration")
  const config = { ...listener(socket, origin), login: owner.login }
  if (config.origin === owner.origin || config.socket === owner.socket) throw new Error("The key page needs its own origin and socket")
  return config
}

export type OwnerConfig = NonNullable<ReturnType<typeof ownerConfig>>

// Call only on the separate Unix listener. No HTTP header selects this path.
export function verifyOwner(req: Pick<IncomingMessage, "method" | "url" | "headersDistinct">, config: OwnerConfig) {
  const headers = req.headersDistinct
  const exact = (name: string, value: string) => headers[name]?.length === 1 && headers[name][0] === value
  // Serve rewrites Host for Unix backends and sets the original authority separately.
  if (!exact("host", "localhost") || !exact("x-forwarded-host", config.host) ||
      !exact("x-forwarded-proto", "https") || !exact("tailscale-user-login", config.login) || headers.authorization)
    throw new Failure(403)
  if (!req.url?.startsWith("/v1/")) return
  // Ambient identity needs a same-origin browser boundary, including for reads.
  if (!exact("x-pirlo-console", "1") ||
      (headers["sec-fetch-site"] && !exact("sec-fetch-site", "same-origin")) ||
      ((req.method !== "GET" || headers.origin) && !exact("origin", config.origin)))
    throw new Failure(403)
}
