import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { isIPv4 } from "node:net"
import tls from "node:tls"

// A pinned TLS relay for devices whose certificate OpenShell cannot verify, such as a UniFi
// console's self-signed certificate that names unifi.local but not its LAN address.
//
// OpenShell connects to the relay as an ordinary HTTPS destination (host.openshell.internal, a
// certificate from a name-constrained CA in the gateway's additional_ca_bundle). The relay opens
// TLS to exactly one device and passes bytes only after the device presents the certificate whose
// SHA-256 fingerprint the owner confirmed. It never parses, stores or logs what passes through.

export const RELAY_HOST = "host.openshell.internal"

export interface RelayTarget { id: string, host: string, port: number, pin: string, relay: number }

export interface RelayConfig { listen: string, ports: [number, number], cert: Buffer, key: Buffer }

export function relayConfig(env: NodeJS.ProcessEnv): RelayConfig | undefined {
  const { PIRLO_RELAY_LISTEN: listen, PIRLO_RELAY_PORTS: ports, PIRLO_RELAY_CERT: cert, PIRLO_RELAY_KEY: key } = env
  if ([listen, ports, cert, key].every(v => v === undefined)) return
  const range = /^(\d{4,5})-(\d{4,5})$/.exec(ports ?? "")
  if (!listen || !isIPv4(listen) || !range || !cert || !key) throw new Error("Incomplete relay configuration")
  const [low, high] = [Number(range[1]), Number(range[2])]
  if (low < 1024 || high > 65535 || low > high || high - low > 999) throw new Error("Invalid relay port range")
  return { listen, ports: [low, high], cert: readFileSync(cert), key: readFileSync(key) }
}

export const fingerprintOf = (der: Buffer) => createHash("sha256").update(der).digest("hex")

// One connection per accepted client, a little slack for retries and parallel requests.
const MAX_CONNECTIONS = 16
const IDLE_MS = 60_000
const CONNECT_MS = 10_000

export class Relay {
  config: RelayConfig
  servers = new Map<string, { server: tls.Server, target: RelayTarget }>()
  // Called once per refused handshake: the device presented another certificate.
  mismatch: (id: string) => void

  constructor(config: RelayConfig, mismatch: (id: string) => void = () => {}) {
    this.config = config
    this.mismatch = mismatch
  }

  // The lowest free port in the range. Ports already saved on items stay with them.
  allocate(taken: number[]) {
    for (let port = this.config.ports[0]; port <= this.config.ports[1]; port++)
      if (!taken.includes(port)) return port
    throw new Error("No relay port free")
  }

  inRange(port: number) {
    return Number.isInteger(port) && port >= this.config.ports[0] && port <= this.config.ports[1]
  }

  // Start, or restart with a new pin, the listener for one item.
  async open(target: RelayTarget) {
    if (!isIPv4(target.host) || !/^[0-9a-f]{64}$/.test(target.pin) || !this.inRange(target.relay))
      throw new Error("Invalid relay target")
    await this.close(target.id)
    const server = tls.createServer({ cert: this.config.cert, key: this.config.key, minVersion: "TLSv1.2" })
    server.maxConnections = MAX_CONNECTIONS
    server.on("secureConnection", client => this.relay(client, target))
    // A client that never completes its handshake is dropped without a trace.
    server.on("tlsClientError", () => {})
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject)
      server.listen(target.relay, this.config.listen, () => {
        server.off("error", reject)
        resolve()
      })
    })
    this.servers.set(target.id, { server, target })
  }

  async close(id: string) {
    const entry = this.servers.get(id)
    if (!entry) return
    this.servers.delete(id)
    entry.server.close()
    await new Promise(resolve => setImmediate(resolve))
  }

  async closeAll() {
    await Promise.all([...this.servers.keys()].map(id => this.close(id)))
  }

  private relay(client: tls.TLSSocket, target: RelayTarget) {
    // Nothing from the client is read until the device has proven its identity.
    client.pause()
    client.setTimeout(IDLE_MS, () => client.destroy())
    client.on("error", () => {})
    const device = tls.connect({
      host: target.host, port: target.port, minVersion: "TLSv1.2",
      // The owner's pin replaces CA and name checks. It is compared below, before any byte passes.
      rejectUnauthorized: false, checkServerIdentity: () => undefined,
    })
    const timer = setTimeout(() => device.destroy(), CONNECT_MS)
    const end = () => {
      clearTimeout(timer)
      client.destroy()
      device.destroy()
    }
    device.on("error", end)
    client.on("close", end)
    device.on("close", end)
    device.once("secureConnect", () => {
      clearTimeout(timer)
      const der = device.getPeerCertificate()?.raw
      if (!der || fingerprintOf(der) !== target.pin) {
        end()
        this.mismatch(target.id)
        return
      }
      device.setTimeout(IDLE_MS, () => device.destroy())
      device.pipe(client)
      client.pipe(device)
      client.resume()
    })
  }
}
