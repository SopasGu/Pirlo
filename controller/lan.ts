import dgram from "node:dgram"
import { X509Certificate } from "node:crypto"
import tls from "node:tls"
import { fingerprintOf } from "./relay.ts"
import { privateIPv4 } from "./vault.ts"

// What a device's certificate says, read from one TLS handshake. Nothing is sent after it:
// no request, no key. The owner compares the fingerprint and trusts it, or not.
export interface Certificate {
  sha256: string, subject: string, issuer: string, names: string[], notAfter: number,
  selfSigned: boolean, // issuer and subject match
  verified: boolean,   // a public CA vouches for it under this address, so no pin is needed
}

const label = (text: string) => /^[\x20-\x7e]{0,120}$/.test(text) ? text : ""

function describe(der: Buffer, verified: boolean): Certificate {
  const x = new X509Certificate(der)
  const cn = (dn: string) => label(/(?:^|\n)CN=([^\n]*)/.exec(dn)?.[1] ?? "")
  const names = (x.subjectAltName ?? "").split(", ").filter(Boolean).slice(0, 12)
    .map(n => label(n.replace(/^(DNS|IP Address):/, ""))).filter(Boolean)
  return { sha256: fingerprintOf(der), subject: cn(x.subject), issuer: cn(x.issuer), names,
    notAfter: Date.parse(x.validTo), selfSigned: x.subject === x.issuer, verified }
}

export function inspect(host: string, port: number, timeout = 5000): Promise<Certificate> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, rejectUnauthorized: false, minVersion: "TLSv1.2" })
    const fail = () => {
      socket.destroy()
      reject(new Error("unreachable"))
    }
    socket.setTimeout(timeout, fail)
    socket.on("error", fail)
    socket.once("secureConnect", () => {
      const der = socket.getPeerCertificate()?.raw
      // Node checks the chain; the address is checked here, the way OpenShell would.
      const verified = socket.authorized && !tls.checkServerIdentity(host, socket.getPeerCertificate())
      socket.destroy()
      if (!der) return reject(new Error("unreachable"))
      resolve(describe(der, verified))
    })
  })
}

// UniFi devices answer a 4-byte probe on UDP 10001 with type-length-value records.
const PROBE = Buffer.from([1, 0, 0, 0])
const TAGS: Record<number, "name" | "model" | "platform"> = { 0x0b: "name", 0x0c: "model", 0x15: "platform" }
// Console families seen in the field. A device outside them can still be added by address.
const CONSOLE = /^(UDM|UDR|UDW|UCG|UCK|UNVR|UX|EFG|UDMA|UCGA|UDRA|UCKG)/i

export interface Device { host: string, name: string, model: string, console: boolean }

export function parseAnnouncement(packet: Buffer) {
  if (packet.length < 4 || packet[0] !== 1) return
  const info: Record<string, string> = {}
  for (let i = 4; i + 3 <= packet.length;) {
    const tag = packet[i], length = packet.readUInt16BE(i + 1)
    const value = packet.subarray(i + 3, i + 3 + length)
    i += 3 + length
    if (TAGS[tag] && value.length === length) info[TAGS[tag]] = label(value.toString("utf8")).slice(0, 60)
  }
  return info
}

export interface DiscoverOptions { target?: string, port?: number, wait?: number, accept?: (host: string) => boolean }

export async function discover({ target = "255.255.255.255", port = 10001, wait = 2500,
                                 accept = privateIPv4 }: DiscoverOptions = {}): Promise<Device[]> {
  const socket = dgram.createSocket("udp4")
  const found = new Map<string, Device>()
  socket.on("message", (packet, from) => {
    if (found.size >= 64 || !accept(from.address)) return
    const info = parseAnnouncement(packet)
    if (!info) return
    const name = info.name ?? info.model ?? "UniFi device", model = info.model ?? info.platform ?? ""
    found.set(from.address, { host: from.address, name, model,
      console: CONSOLE.test(model) || CONSOLE.test(info.platform ?? "") || CONSOLE.test(name) })
  })
  socket.on("error", () => {})
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject)
      socket.bind(0, () => resolve())
    })
    socket.setBroadcast(true)
    socket.send(PROBE, port, target)
    await new Promise(resolve => setTimeout(resolve, wait / 2))
    socket.send(PROBE, port, target)
    await new Promise(resolve => setTimeout(resolve, wait / 2))
  } finally {
    socket.close()
  }
  return [...found.values()].sort((a, b) => Number(b.console) - Number(a.console)
    || a.host.localeCompare(b.host, undefined, { numeric: true }))
}
