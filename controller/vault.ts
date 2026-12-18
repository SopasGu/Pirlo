import { randomUUID } from "node:crypto"
import { isIPv4 } from "node:net"
import { config, digest, type Binding } from "./catalog.ts"
import { fieldValue } from "./service.ts"
import { Failure, type Grant, type Store, type VaultItem } from "./store.ts"
import type { Runtime } from "./controller.ts"

// What OpenShell reports about a provider. Never a value: OpenShell returns key names only.
export interface ProviderRecord { id: string, type: string, keys: string[], version: number }

// Grants that may still hold, or be about to hold, the credential.
const live = ["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"]

export function privateIPv4(host: string) {
  if (!isIPv4(host)) return false
  const [a, b] = host.split(".").map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

// Printable ASCII without spaces, so the key cannot split a header. Errors never include it.
function secret(value: unknown) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,512}$/.test(value)) throw new Failure(400)
  return value
}

function only(data: unknown, names: string[]): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).some(key => !names.includes(key))) throw new Failure(400)
}

const fingerprint = (r: ProviderRecord) => digest([r.id, r.type, r.keys, r.version])

export class Vault {
  store: Store
  runtime: Runtime
  now: () => number
  grants: () => Grant[]
  // One Vault change or test at a time. "cleanup" holds until a test sandbox is confirmed gone.
  busy?: "add" | "rotate" | "remove" | "test" | "cleanup"
  leftovers = new Set<string>()
  job?: Promise<void>

  constructor(store: Store, runtime: Runtime, now: () => number, grants: () => Grant[]) {
    this.store = store
    this.runtime = runtime
    this.now = now
    this.grants = grants
  }

  item() {
    return this.store.vaultItems().find(item => item.provider === config.provider)
  }

  view() {
    const spec = config.vault!
    return {
      adapter: { title: config.title, hosts: spec.hosts, ports: spec.ports, fields: spec.fields,
        test: spec.test, provider: config.provider },
      items: this.store.vaultItems().map(({ openshell: _, ...item }) => item),
      busy: this.busy ?? null, events: this.store.vaultHistory(),
    }
  }

  // The destination for new grants. Refused while a change is in progress or OpenShell disagrees.
  binding(): Binding {
    const item = this.item()
    if (!item || item.mismatch || ["add", "rotate", "remove"].includes(this.busy ?? "")) throw new Failure(409)
    return { host: item.host, port: item.port, fields: item.fields, item: item.id, revision: item.revision }
  }

  private async observed() {
    return this.runtime.credential!(config.provider)
  }

  // Fail closed when OpenShell's provider is not the one Pirlo recorded, or the grant predates a change.
  async check(grant?: Grant) {
    const item = this.item()
    if (!item || item.mismatch) throw new Error("Credential unavailable")
    if (grant && (grant.scope.credential?.item !== item.id || grant.scope.credential.revision !== item.revision))
      throw new Error("Credential changed")
    const record = await this.observed()
    if (!record || record.type !== config.profile || fingerprint(record) !== item.openshell) {
      this.mark(item, "changed_outside_pirlo")
      throw new Error("Credential changed")
    }
  }

  private mark(item: VaultItem, result: string) {
    const current = this.item()
    if (current?.id !== item.id || current.mismatch) return
    this.store.vault(item.id, { ...current, mismatch: true, updated: this.now() }, this.now(), "blocked", result)
  }

  private claim(kind: NonNullable<Vault["busy"]>, item?: VaultItem) {
    if (this.busy) throw new Failure(409)
    if (item && kind !== "test" && this.grants().some(g => live.includes(g.state))) throw new Failure(409)
    this.busy = kind
  }

  // Requests made against an older revision can never be approved. Close them visibly.
  private invalidate(item: VaultItem) {
    for (const g of this.grants())
      if (g.state === "requested" && g.scope.credential?.item === item.id)
        this.store.save({ ...g, state: "denied", reason: "credential_changed" }, this.now(), "controller")
  }

  private destination(data: Record<string, unknown>) {
    const spec = config.vault!
    const { host, port, fields } = data
    if (typeof host !== "string" || typeof port !== "number") throw new Failure(400)
    if (spec.hosts === "private-ip" ? !privateIPv4(host) : !spec.hosts.includes(host)) throw new Failure(400)
    if (!spec.ports.includes(port)) throw new Failure(400)
    const values: Record<string, string> = {}
    only(fields ?? {}, Object.keys(spec.fields))
    for (const [name, field] of Object.entries(spec.fields)) {
      const value = (fields as Record<string, unknown> | undefined)?.[name]
      if (!fieldValue(field, value)) throw new Failure(400)
      values[name] = value as string
    }
    return { host, port, fields: values }
  }

  private async recorded() {
    const record = await this.observed()
    if (!record || record.type !== config.profile || record.keys.length !== 1 || record.keys[0] !== config.variable)
      throw new Error("Unexpected provider")
    return fingerprint(record)
  }

  async add(data: unknown) {
    only(data, ["host", "port", "fields", "key"])
    const destination = this.destination(data)
    const key = secret(data.key)
    if (this.item()) throw new Failure(409)
    this.claim("add")
    try {
      // A provider Pirlo did not create is never adopted.
      if (await this.observed()) throw new Failure(409)
      const id = randomUUID()
      try {
        await this.runtime.storeCredential!(config.provider, key, false)
        const openshell = await this.recorded()
        const at = this.now()
        const item = { id, adapter: config.profile, provider: config.provider, ...destination,
          revision: randomUUID(), created: at, updated: at, openshell }
        this.store.vault(id, item, at, "added", "ok")
        return this.public(item)
      } catch {
        // Leave nothing behind that a later add could mistake for this one.
        await this.runtime.deleteCredential!(config.provider).catch(() => {})
        this.store.vault(id, undefined, this.now(), "add_failed", "openshell_error")
        throw new Failure(502)
      }
    } finally {
      this.busy = undefined
    }
  }

  async rotate(id: string, data: unknown) {
    only(data, ["key"])
    const key = secret(data.key)
    const item = this.item()
    if (!item || item.id !== id) throw new Failure(404)
    this.claim("rotate", item)
    try {
      this.invalidate(item)
      try {
        await this.runtime.storeCredential!(config.provider, key, true)
        const openshell = await this.recorded()
        const next = { ...item, revision: randomUUID(), updated: this.now(), openshell, mismatch: undefined, test: undefined }
        this.store.vault(id, next, this.now(), "rotated", "ok")
        return this.public(next)
      } catch {
        this.mark(item, "rotate_failed")
        throw new Failure(502)
      }
    } finally {
      this.busy = undefined
    }
  }

  async remove(id: string, data: unknown) {
    only(data, [])
    const item = this.item()
    if (!item || item.id !== id) throw new Failure(404)
    this.claim("remove", item)
    try {
      this.invalidate(item)
      try {
        await this.runtime.deleteCredential!(config.provider)
        if (await this.observed()) throw new Error("Provider still present")
      } catch {
        this.mark(item, "remove_failed")
        throw new Failure(502)
      }
      this.store.vault(id, undefined, this.now(), "removed", "ok")
      return { removed: id }
    } finally {
      this.busy = undefined
    }
  }

  // Send the adapter's read-only test request through OpenShell's own credential injection.
  test(id: string, data: unknown) {
    only(data, [])
    const item = this.item()
    if (!item || item.id !== id) throw new Failure(404)
    this.claim("test", item)
    const name = "pirlo-" + digest(randomUUID()).slice(0, 13)
    this.job = (async () => {
      let result: string
      try {
        await this.check()
        result = await this.runtime.probe!(this.binding(), name)
      } catch (error) {
        result = error instanceof Error && error.message === "Credential changed" ? "changed_outside_pirlo"
          : error instanceof Error && error.name === "CleanupUnconfirmed" ? "cleanup_unconfirmed" : "setup_failed"
      }
      const current = this.item()
      if (current?.id === id)
        this.store.vault(id, { ...current, test: { at: this.now(), result } }, this.now(), "tested", result)
      if (result === "cleanup_unconfirmed") {
        this.leftovers.add(name)
        this.busy = "cleanup"
      } else this.busy = undefined
    })()
    return { testing: id }
  }

  // Retry removal of test sandboxes whose deletion was not confirmed. Changes wait until it succeeds.
  private ticking = false

  async tick() {
    if (this.busy !== "cleanup" || this.ticking) return
    this.ticking = true
    try {
      await this.sweep()
    } finally {
      this.ticking = false
    }
  }

  private async sweep() {
    for (const name of [...this.leftovers]) {
      try {
        await this.runtime.remove(name)
        this.leftovers.delete(name)
      } catch {}
    }
    if (!this.leftovers.size) this.busy = undefined
  }

  async reconcile() {
    const item = this.item()
    if (!item || item.mismatch) return
    try {
      await this.check()
    } catch {}
  }

  public({ openshell: _, ...item }: VaultItem) {
    return item
  }
}
