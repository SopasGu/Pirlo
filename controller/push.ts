import { createECDH, createPrivateKey, createPublicKey, generateKeyPairSync, hkdfSync, randomBytes, sign, createCipheriv,
  type ECDH, type KeyObject } from "node:crypto"
import { Failure, type Store } from "./store.ts"

// Web Push alerts to the owner's phone when an agent asks for something.
//
// The alert only says that a request is waiting and opens its card; the decision is still made in
// Pirlo's console, under the owner's identity. Alerts are encrypted to the device (RFC 8291), so
// the push service that carries them (Apple, Google, Mozilla, Microsoft) cannot read them, and
// signed with Pirlo's own VAPID key (RFC 8292). Subscriptions are accepted only for those push
// services, so the owner API cannot be used to make the controller post to other hosts.

const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.notify\.windows\.com$/]
const MAX_DEVICES = 10

export interface Subscription { endpoint: string, p256dh: string, auth: string, created: number }
export interface Alert { title: string, body: string, url: string, tag: string }
export type Post = (url: string, init: { method: "POST", headers: Record<string, string>, body: Uint8Array }) =>
  Promise<{ status: number }>

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url")
const unb64 = (s: string) => Buffer.from(s, "base64url")

export function pushEndpoint(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 1024) throw new Failure(400)
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Failure(400)
  }
  if (url.protocol !== "https:" || url.port || url.username || url.password || !PUSH_HOSTS.some(h => h.test(url.hostname)))
    throw new Failure(400)
  return url.href
}

// RFC 8291 "aes128gcm" encryption of one message to one browser subscription.
export function encrypt(payload: Uint8Array, p256dh: Buffer, auth: Buffer, salt = randomBytes(16), sender?: ECDH) {
  if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Failure(400)
  if (!sender) {
    sender = createECDH("prime256v1")
    sender.generateKeys()
  }
  const asPublic = sender.getPublicKey()
  const shared = sender.computeSecret(p256dh)
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), p256dh, asPublic])
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, keyInfo, 32))
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16))
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12))
  const cipher = createCipheriv("aes-128-gcm", cek, nonce)
  const body = Buffer.concat([cipher.update(Buffer.concat([payload, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()])
  const header = Buffer.alloc(21)
  salt.copy(header, 0)
  header.writeUInt32BE(4096, 16)
  header.writeUInt8(65, 20)
  return Buffer.concat([header, asPublic, body])
}

export class Push {
  store: Store
  now: () => number
  post: Post
  contact: string
  private key: KeyObject
  readonly publicKey: string

  constructor(store: Store, now: () => number, post: Post = (url, init) => fetch(url, { ...init, body: new Blob([init.body as Uint8Array<ArrayBuffer>]), signal: AbortSignal.timeout(10_000) }),
    contact = "https://github.com/SopasGu/Pirlo") {
    this.store = store
    this.now = now
    this.post = post
    this.contact = contact
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS push_key (id INTEGER PRIMARY KEY CHECK (id = 1), jwk TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS push_subscriptions (endpoint TEXT PRIMARY KEY, record TEXT NOT NULL);
    `)
    let row = store.db.prepare("SELECT jwk FROM push_key WHERE id = 1").get() as { jwk: string } | undefined
    if (!row) {
      const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
      row = { jwk: JSON.stringify(privateKey.export({ format: "jwk" })) }
      store.db.prepare("INSERT INTO push_key VALUES (1, ?)").run(row.jwk)
    }
    this.key = createPrivateKey({ key: JSON.parse(row.jwk), format: "jwk" })
    const jwk = createPublicKey(this.key).export({ format: "jwk" })
    this.publicKey = b64(Buffer.concat([Buffer.from([4]), unb64(jwk.x!), unb64(jwk.y!)]))
  }

  devices() {
    return (this.store.db.prepare("SELECT record FROM push_subscriptions").all() as { record: string }[])
      .map(r => JSON.parse(r.record) as Subscription)
  }

  view(endpoint?: string) {
    return { publicKey: this.publicKey, devices: this.devices().length,
      ...(endpoint === undefined ? {} : { thisDevice: this.devices().some(d => d.endpoint === endpoint) }) }
  }

  subscribe(data: unknown) {
    const { endpoint, keys } = (data ?? {}) as { endpoint?: unknown, keys?: { p256dh?: unknown, auth?: unknown } }
    if (!data || typeof data !== "object" || Object.keys(data).sort().join() !== "endpoint,keys" || !keys
        || typeof keys !== "object" || Object.keys(keys).sort().join() !== "auth,p256dh"
        || typeof keys.p256dh !== "string" || typeof keys.auth !== "string") throw new Failure(400)
    const url = pushEndpoint(endpoint)
    const p256dh = unb64(keys.p256dh), auth = unb64(keys.auth)
    if (p256dh.length !== 65 || p256dh[0] !== 4 || auth.length !== 16) throw new Failure(400)
    try {
      // A point that is not on the curve cannot be encrypted to; refuse it now, not at the first alert.
      const probe = createECDH("prime256v1")
      probe.generateKeys()
      probe.computeSecret(p256dh)
    } catch {
      throw new Failure(400)
    }
    const known = this.devices().some(d => d.endpoint === url)
    if (!known && this.devices().length >= MAX_DEVICES) throw new Failure(409)
    const record: Subscription = { endpoint: url, p256dh: b64(p256dh), auth: b64(auth), created: this.now() }
    this.store.db.prepare(`INSERT INTO push_subscriptions VALUES (?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET record = excluded.record`).run(url, JSON.stringify(record))
    return this.view(url)
  }

  unsubscribe(data: unknown) {
    const { endpoint } = (data ?? {}) as { endpoint?: unknown }
    if (!data || typeof data !== "object" || Object.keys(data).join() !== "endpoint") throw new Failure(400)
    const url = pushEndpoint(endpoint)
    this.store.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(url)
    return this.view(url)
  }

  // A signed VAPID token for one push service, valid for 12 hours.
  vapid(endpoint: string) {
    const head = b64(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })))
    const claims = b64(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin,
      exp: Math.floor(this.now() / 1000) + 12 * 3600, sub: this.contact })))
    const signature = sign("sha256", Buffer.from(head + "." + claims), { key: this.key, dsaEncoding: "ieee-p1363" })
    return `vapid t=${head}.${claims}.${b64(signature)}, k=${this.publicKey}`
  }

  // Sends one alert to every device. A device the push service says is gone is forgotten.
  async send(alert: Alert, ttl = 120) {
    const payload = Buffer.from(JSON.stringify(alert))
    const results = await Promise.all(this.devices().map(async d => {
      try {
        const { status } = await this.post(d.endpoint, { method: "POST", body: encrypt(payload, unb64(d.p256dh), unb64(d.auth)),
          headers: { "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream", TTL: String(ttl),
            Urgency: "high", Topic: alert.tag.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32), Authorization: this.vapid(d.endpoint) } })
        if (status === 404 || status === 410) this.store.db.prepare("DELETE FROM push_subscriptions WHERE endpoint = ?").run(d.endpoint)
        return status
      } catch {
        return 0
      }
    }))
    return results
  }
}
