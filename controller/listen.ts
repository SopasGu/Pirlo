import { isIPv4 } from "node:net"

// The worker API can also listen on one tailnet address, for an agent on another
// machine. The owner view never does: it stays on the Unix socket behind Serve.
export function tailnetAddress(env: NodeJS.ProcessEnv) {
  const value = env.PIRLO_LISTEN
  if (value === undefined) return
  const octets = value.split(".").map(Number)
  if (!isIPv4(value) || octets.join(".") !== value || octets[0] !== 100 || octets[1] < 64 || octets[1] > 127)
    throw new Error("PIRLO_LISTEN must be one tailnet IPv4 address in 100.64.0.0/10")
  return value
}
