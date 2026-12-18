import { randomUUID } from "node:crypto"
import { isIPv4 } from "node:net"
import { digest, services, type Binding, type ServiceDef } from "./catalog.ts"
import { fieldValue } from "./service.ts"
import { Failure, type Grant, type Store, type VaultItem } from "./store.ts"
import type { Runtime } from "./controller.ts"

// What OpenShell reports about a provider. Never a value: OpenShell returns key names only.
export interface ProviderRecord { id: string, type: string, keys: string[], version: number }

// Grants that may still hold, or be about to hold, the credential.
const live = ["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"]

type Kind = "add" | "rotate" | "remove" | "test" | "cleanup"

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

// Each item gets its own OpenShell provider, so two consoles of one adapter never share a key.
export const providerName = (service: string, id: string) => service + "-" + digest(id).slice(0, 8)

export class Vault {
  store: Store
  runtime: Runtime
  now: () => number
  grants: () => Grant[]
  adapters: ServiceDef[]
  // One change or test per item at a time. An add holds "add:<service>" until the item exists.
  // "cleanup" holds an item until its test sandbox is confirmed gone.
  busy = new Map<string, Kind>()
  leftovers = new Map<string, Set<string>>()
  job?: Promise<void>

  // Closes every live grant on an item once OpenShell no longer matches it, or it is removed.
  private changed: (item: string) => void
  private checked = new Map<string, number>()
  private checking = new Set<string>()
  private ticking = false

  constructor(store: Store, runtime: Runtime, now: () => number, grants: () => Grant[],
              changed: (item: string) => void = () => {}, adapters = services.filter(s => s.spec.vault)) {
    this.store = store
    this.runtime = runtime
    this.now = now
    this.grants = grants
    this.changed = changed
    this.adapters = adapters
  }

  private adapter(id: string) {
    const found = this.adapters.find(s => s.id === id)
    if (!found) throw new Failure(404)
    return found
  }

  items() {
    return this.store.vaultItems().filter(item => this.adapters.some(s => s.id === item.service))
  }

  get(id: string) {
    const item = this.items().find(item => item.id === id)
    if (!item) throw new Failure(404)
    return item
  }

  // The legacy single-resource case: the one item of the one Vault adapter.
  only() {
    const items = this.items()
    if (this.adapters.length !== 1 || items.length !== 1) throw new Failure(409)
    return items[0]
  }

  view() {
    return {
      adapters: this.adapters.map(s => {
        const spec = s.spec.vault!
        return { service: s.id, title: s.title, hosts: spec.hosts, ports: spec.ports, fields: spec.fields, test: spec.test }
      }),
      items: this.items().map(item => ({ ...this.public(item), busy: this.busy.get(item.id) ?? null })),
      adding: this.adapters.filter(s => this.busy.has("add:" + s.id)).map(s => s.id),
      events: this.store.vaultHistory(),
    }
  }

  // The destination for new grants on an item. Refused while it changes or OpenShell disagrees.
  binding(id: string): Binding {
    const item = this.get(id)
    if (item.mismatch || ["add", "rotate", "remove"].includes(this.busy.get(id) ?? "")) throw new Failure(409)
    // The saved destination must still satisfy the adapter this controller runs with.
    try {
      const service = this.adapter(item.service)
      if (item.adapter !== service.spec.profile || item.provider !== providerName(service.id, item.id))
        throw new Error("Adapter changed")
      this.destination(service, { host: item.host, port: item.port, fields: item.fields })
    } catch {
      throw new Failure(409)
    }
    return { service: item.service, provider: item.provider, host: item.host, port: item.port, fields: item.fields,
      item: item.id, revision: item.revision }
  }

  private async observed(item: { provider: string }) {
    return this.runtime.credential!(item.provider)
  }

  // Fail closed when OpenShell's provider is not the one Pirlo recorded, or the grant predates a change.
  async check(grant: Grant | undefined, id = grant?.scope.credential?.item) {
    const item = id ? this.items().find(item => item.id === id) : undefined
    if (!item || item.mismatch) throw new Error("Credential unavailable")
    if (grant && grant.scope.credential?.revision !== item.revision) throw new Error("Credential changed")
    const record = await this.observed(item)
    if (!record || record.type !== item.adapter || fingerprint(record) !== item.openshell) {
      this.mark(item, "changed_outside_pirlo")
      throw new Error("Credential changed")
    }
  }

  private mark(item: VaultItem, result: string) {
    const current = this.items().find(i => i.id === item.id)
    if (current && !current.mismatch)
      this.store.vault(item.id, { ...current, mismatch: true, updated: this.now() }, this.now(), "blocked", result)
    this.changed(item.id)
  }

  private claim(key: string, kind: Kind, item?: VaultItem) {
    if (this.busy.has(key)) throw new Failure(409)
    // Only grants on this item block a change to it.
    if (item && kind !== "test"
        && this.grants().some(g => live.includes(g.state) && g.scope.credential?.item === item.id))
      throw new Failure(409)
    this.busy.set(key, kind)
  }

  // Requests made against an older revision can never be approved. Close them visibly.
  private invalidate(item: VaultItem) {
    for (const g of this.grants())
      if (g.state === "requested" && g.scope.credential?.item === item.id)
        this.store.save({ ...g, state: "denied", reason: "credential_changed" }, this.now(), "controller")
  }

  private destination(service: ServiceDef, data: Record<string, unknown>) {
    const spec = service.spec.vault!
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

  private async recorded(service: ServiceDef, item: { provider: string }) {
    const record = await this.observed(item)
    if (!record || record.type !== service.spec.profile || record.keys.length !== 1
        || record.keys[0] !== service.spec.variable)
      throw new Error("Unexpected provider")
    return { openshell: fingerprint(record), providerId: record.id }
  }

  async add(data: unknown) {
    only(data, ["service", "host", "port", "fields", "key"])
    // With one adapter the service may be omitted.
    const service = data.service === undefined && this.adapters.length === 1 ? this.adapters[0]
      : this.adapter(typeof data.service === "string" ? data.service : "")
    const destination = this.destination(service, data)
    const key = secret(data.key)
    // One item per destination and field set: a duplicate would be a second key for one console.
    if (this.items().some(i => i.service === service.id && i.host === destination.host
        && i.port === destination.port && digest(i.fields) === digest(destination.fields))) throw new Failure(409)
    const busy = "add:" + service.id
    this.claim(busy, "add")
    try {
      const id = randomUUID()
      const provider = providerName(service.id, id)
      // A provider Pirlo did not create is never adopted.
      if (await this.observed({ provider })) throw new Failure(409)
      const at = this.now()
      // Saved, blocked, before OpenShell is touched: a crash part way leaves an item the owner can remove.
      const pending: VaultItem = { id, service: service.id, adapter: service.spec.profile, provider, ...destination,
        revision: randomUUID(), created: at, updated: at, openshell: "", mismatch: true }
      this.store.vault(id, pending, at, "adding", "pending")
      let created = false
      try {
        await this.runtime.storeCredential!(provider, key, false, service.spec.profile, service.spec.variable)
        created = true
        const item = { ...pending, ...await this.recorded(service, pending), mismatch: undefined, updated: this.now() }
        this.store.vault(id, item, this.now(), "added", "ok")
        return this.public(item)
      } catch {
        // Delete only a provider this call created and confirm it is gone. Otherwise keep the
        // blocked item, so the owner sees it and can remove it.
        try {
          if (!created) throw new Error("Creation not confirmed")
          await this.runtime.deleteCredential!(provider)
          if (await this.observed(pending)) throw new Error("Provider still present")
          this.store.vault(id, undefined, this.now(), "add_failed", "openshell_error")
        } catch {
          this.store.vault(id, { ...pending, updated: this.now() }, this.now(), "add_failed", "cleanup_needed")
        }
        throw new Failure(502)
      }
    } finally {
      this.busy.delete(busy)
    }
  }

  async rotate(id: string, data: unknown) {
    only(data, ["key"])
    const key = secret(data.key)
    const item = this.get(id)
    const service = this.adapter(item.service)
    this.claim(id, "rotate", item)
    try {
      this.invalidate(item)
      // Rotation writes only to the provider Pirlo created. Anything else must be removed first.
      const before = await this.observed(item).catch(() => undefined)
      if (!before || !item.providerId || before.id !== item.providerId) {
        this.mark(item, "foreign_provider")
        throw new Failure(409)
      }
      try {
        await this.runtime.storeCredential!(item.provider, key, true, service.spec.profile, service.spec.variable)
        const after = await this.recorded(service, item)
        if (after.providerId !== item.providerId) throw new Error("Provider replaced")
        const next = { ...item, ...after, revision: randomUUID(), updated: this.now(), mismatch: undefined, test: undefined }
        this.store.vault(id, next, this.now(), "rotated", "ok")
        return this.public(next)
      } catch {
        this.mark(item, "rotate_failed")
        throw new Failure(502)
      }
    } finally {
      this.busy.delete(id)
    }
  }

  async remove(id: string, data: unknown) {
    only(data, [])
    const item = this.get(id)
    this.claim(id, "remove", item)
    try {
      this.invalidate(item)
      try {
        await this.runtime.deleteCredential!(item.provider)
        if (await this.observed(item)) throw new Error("Provider still present")
      } catch {
        this.mark(item, "remove_failed")
        throw new Failure(502)
      }
      this.store.vault(id, undefined, this.now(), "removed", "ok")
      this.changed(id)
      return { removed: id }
    } finally {
      this.busy.delete(id)
    }
  }

  // Send the adapter's read-only test request through OpenShell's own credential injection.
  test(id: string, data: unknown) {
    only(data, [])
    const item = this.get(id)
    this.claim(id, "test", item)
    const name = "pirlo-" + digest(randomUUID()).slice(0, 13)
    this.job = (async () => {
      let result = "setup_failed"
      try {
        try {
          await this.check(undefined, id)
          result = await this.runtime.probe!(this.binding(id), name)
        } catch (error) {
          const message = error instanceof Error ? error.message : ""
          result = ["Credential changed", "Credential unavailable"].includes(message) ? "changed_outside_pirlo"
            : error instanceof Error && error.name === "CleanupUnconfirmed" ? "cleanup_unconfirmed" : "setup_failed"
        }
        const current = this.items().find(i => i.id === id)
        if (current)
          this.store.vault(id, { ...current, test: { at: this.now(), result } }, this.now(), "tested", result)
      } catch {
        // A failed history write must not crash the controller. The busy state still clears below.
      } finally {
        if (result === "cleanup_unconfirmed") {
          this.leftovers.set(id, new Set([...this.leftovers.get(id) ?? [], name]))
          this.busy.set(id, "cleanup")
        } else this.busy.delete(id)
      }
    })()
    return { testing: id }
  }

  async tick() {
    // While a grant on an item is live, compare OpenShell with the saved record every 15 seconds.
    for (const item of this.items()) {
      if (item.mismatch || this.checking.has(item.id) || this.now() - (this.checked.get(item.id) ?? 0) < 15_000
          || !this.grants().some(g => live.includes(g.state) && g.scope.credential?.item === item.id)) continue
      this.checking.add(item.id)
      this.checked.set(item.id, this.now())
      this.check(undefined, item.id).catch(() => {}).finally(() => this.checking.delete(item.id))
    }
    if (this.ticking || !this.leftovers.size) return
    this.ticking = true
    try {
      await this.sweep()
    } finally {
      this.ticking = false
    }
  }

  // Retry removal of test sandboxes whose deletion was not confirmed. Changes to the item wait.
  private async sweep() {
    for (const [id, names] of [...this.leftovers]) {
      for (const name of [...names]) {
        try {
          await this.runtime.remove(name)
          names.delete(name)
        } catch {}
      }
      if (!names.size) {
        this.leftovers.delete(id)
        if (this.busy.get(id) === "cleanup") this.busy.delete(id)
      }
    }
  }

  async reconcile() {
    for (const item of this.items()) {
      if (item.mismatch) continue
      try {
        await this.check(undefined, item.id)
      } catch {}
    }
  }

  public({ openshell: _, ...item }: VaultItem) {
    return item
  }
}
