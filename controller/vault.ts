import { randomUUID } from "node:crypto"
import { isIPv4 } from "node:net"
import { digest, services, type Binding, type ServiceDef } from "./catalog.ts"
import { fieldValue, fill, type FieldSpec } from "./service.ts"
import { Failure, type Grant, type Store, type VaultItem } from "./store.ts"
import { stepName, type ListRead, type Runtime, type Step } from "./controller.ts"
import { RELAY_HOST, type Relay } from "./relay.ts"
import { hostPort, jsonCopy, webLogin, webPassword, type SigninResult, type WebLogin } from "./web.ts"

// What OpenShell reports about a provider. Never a value: OpenShell returns key names only.
export interface ProviderRecord { id: string, type: string, keys: string[], version: number }

// Grants that may still hold, or be about to hold, the credential.
const live = ["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"]

type Kind = "add" | "rotate" | "remove" | "test" | "cleanup" | "fields" | "trust" | "choices" | "login"

export function privateIPv4(host: string) {
  if (!isIPv4(host)) return false
  const [a, b] = host.split(".").map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}

// Printable ASCII without spaces, so the key cannot split a header, and "Bearer <token>" pasted whole is
// refused rather than sent twice. Bearer tokens are often signed text well past an API key's length. Errors
// never include the value.
export const KEY_LIMIT = 512, TOKEN_LIMIT = 4096
const keyLimit = (service?: ServiceDef) => service?.spec.scheme === "bearer" ? TOKEN_LIMIT : KEY_LIMIT
function secret(value: unknown, service?: ServiceDef) {
  if (typeof value !== "string" || !/^[\x21-\x7e]{8,}$/.test(value) || value.length > keyLimit(service)) throw new Failure(400)
  return value
}

function only(data: unknown, names: string[]): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).some(key => !names.includes(key))) throw new Failure(400)
}

const fingerprint = (r: ProviderRecord) => digest([r.id, r.type, r.keys, r.version])
const pinValue = (value: unknown) => {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/.test(value)) throw new Failure(400)
  return value
}

// One pick list the owner asked for: the values a field may take, read with the item's key.
export interface Option { id: string, label: string }
export interface Picked { field: string, at: number, result: string, options: Option[] }

// The owner opened a key hand-off on the phone: the next key pasted on the desktop page adds this item.
export interface Draft { service: string, host: string, port: number, pin?: string, expires: number,
  state: "waiting" | "saving" | "done" | "failed", item?: string }
export const DRAFT_SECONDS = 300

// Turn whatever a device lists into owner-safe choices: valid field values and short printable names.
export function options(field: FieldSpec, raw: unknown): Option[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: Option[] = []
  for (const entry of raw.slice(0, 500)) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string" || !fieldValue(field, entry[0]) || seen.has(entry[0])) continue
    seen.add(entry[0])
    const label = typeof entry[1] === "string" ? entry[1].replace(/[\p{C}]/gu, "").trim().slice(0, 80) : ""
    out.push({ id: entry[0], label: label || entry[0] })
    if (out.length === 200) break
  }
  return out
}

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
  relay?: Relay
  picked = new Map<string, Picked>()
  // What each item's check sandbox is doing now, in words, with its place in the sequence.
  steps = new Map<string, { text: string, n: number, of: number }>()
  draft?: Draft

  // Closes every live grant on an item once OpenShell no longer matches it, or it is removed.
  private changed: (item: string) => void
  private checked = new Map<string, number>()
  private checking = new Set<string>()
  private ticking = false

  constructor(store: Store, runtime: Runtime, now: () => number, grants: () => Grant[],
              changed: (item: string) => void = () => {}, adapters = services.filter(s => s.spec.vault), relay?: Relay) {
    this.store = store
    this.runtime = runtime
    this.now = now
    this.grants = grants
    this.changed = changed
    this.adapters = adapters
    this.relay = relay
    if (relay) relay.mismatch = id => this.certificateChanged(id)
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
    const draft = this.draft && (this.draft.state !== "waiting" || this.draft.expires > this.now()) ? this.draft : undefined
    return {
      adapters: this.adapters.map(s => {
        const spec = s.spec.vault!
        return { service: s.id, title: s.title, hosts: spec.hosts, ports: spec.ports, fields: spec.fields, test: spec.test,
          inputs: s.spec.inputs, keyLimit: keyLimit(s), ...(s.spec.web ? { web: true } : {}),
          ...(s.spec.scheme ? { scheme: s.spec.scheme } : {}) }
      }),
      items: this.items().map(item => ({ ...this.public(item), busy: this.busy.get(item.id) ?? null,
        step: this.busy.has(item.id) ? this.steps.get(item.id) ?? null : null, missing: this.missing(item), picked: this.picked.get(item.id) ?? null })),
      adding: this.adapters.filter(s => this.busy.has("add:" + s.id)).map(s => s.id),
      relay: !!this.relay, drop: draft ?? null,
      events: this.store.vaultHistory(),
    }
  }

  // Fields the owner has not chosen yet. Until there are none, the item cannot be granted.
  missing(item: VaultItem) {
    const spec = this.adapters.find(s => s.id === item.service)?.spec.vault
    return Object.keys(spec?.fields ?? {}).filter(name => !Object.hasOwn(item.fields, name))
  }

  // The destination for new grants on an item. Refused while it changes or OpenShell disagrees.
  // `partial` admits an item whose fields are not all chosen yet: only Pirlo's own pick-list read uses it.
  // `checking` is the owner's own check.
  binding(id: string, partial = false, checking = false): Binding {
    const item = this.get(id)
    if (item.mismatch || item.pinFailed || ["add", "rotate", "remove", "fields", "trust", "login"].includes(this.busy.get(id) ?? ""))
      throw new Failure(409)
    // Websites lock an account after a few wrong passwords. Once one is refused, only the owner tries again.
    if (item.web && !checking && item.test?.result === "password_rejected") throw new Failure(409)
    // The saved destination must still satisfy the adapter this controller runs with.
    try {
      const service = this.adapter(item.service)
      if (item.adapter !== service.spec.profile || item.provider !== providerName(service.id, item.id))
        throw new Error("Adapter changed")
      if (!!item.web !== !!service.spec.web) throw new Error("Adapter changed")
      if (item.web) {
        if (digest(webLogin(item.web)) !== digest(item.web) || digest(hostPort(new URL(item.web.start).host)) !== digest({ host: item.host, port: item.port }))
          throw new Error("Login changed")
      } else this.destination(service, { host: item.host, port: item.port, fields: item.fields }, partial)
      // A pinned device is reached only through its relay, which checks the pin on every connection.
      if (item.pin && (!this.relay?.inRange(item.relay!) || this.relay.servers.get(item.id)?.target.pin !== item.pin))
        throw new Error("Relay not ready")
    } catch {
      throw new Failure(409)
    }
    const to = item.pin ? { host: RELAY_HOST, port: item.relay! } : { host: item.host, port: item.port }
    return { service: item.service, provider: item.provider, ...to, fields: item.fields, item: item.id, revision: item.revision,
      ...(item.web ? { web: item.web } : {}) }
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

  // `partial`: fields may be left out, to be picked once the key can read the device's lists.
  private destination(service: ServiceDef, data: Record<string, unknown>, partial = false) {
    const spec = service.spec.vault!
    const { host, port, fields } = data
    if (typeof host !== "string" || typeof port !== "number") throw new Failure(400)
    if (spec.hosts === "private-ip" ? !privateIPv4(host) : !spec.hosts.includes(host)) throw new Failure(400)
    if (!spec.ports.includes(port)) throw new Failure(400)
    const values: Record<string, string> = {}
    only(fields ?? {}, Object.keys(spec.fields))
    for (const [name, field] of Object.entries(spec.fields)) {
      const value = (fields as Record<string, unknown> | undefined)?.[name]
      if (value === undefined && partial) continue
      if (!fieldValue(field, value)) throw new Failure(400)
      values[name] = value as string
    }
    return { host, port, fields: values }
  }

  // A pin needs the relay, and only a private address can be pinned.
  private pinned(service: ServiceDef, pin: unknown) {
    if (pin === undefined) return {}
    if (!this.relay || service.spec.vault!.hosts !== "private-ip") throw new Failure(400)
    const taken = this.store.vaultItems().flatMap(i => i.relay ? [i.relay] : [])
    return { pin: pinValue(pin), relay: this.relay.allocate(taken) }
  }

  private async openRelay(item: VaultItem) {
    if (!item.pin) return
    if (!this.relay) throw new Error("No relay")
    await this.relay.open({ id: item.id, host: item.host, port: item.port, pin: item.pin, relay: item.relay! })
  }

  // The device presented a certificate other than the pinned one. Stop until the owner checks it.
  private certificateChanged(id: string) {
    const item = this.items().find(i => i.id === id)
    if (!item || item.pinFailed) return
    this.store.vault(id, { ...item, pinFailed: this.now(), updated: this.now() }, this.now(), "blocked", "certificate_changed")
    this.changed(id)
  }

  private async recorded(service: ServiceDef, item: { provider: string }) {
    const record = await this.observed(item)
    const keys = [service.spec.variable, ...(service.spec.web ? [service.spec.web.jsonVariable] : [])].sort()
    if (!record || record.type !== service.spec.profile || digest([...record.keys].sort()) !== digest(keys))
      throw new Error("Unexpected provider")
    return { openshell: fingerprint(record), providerId: record.id }
  }

  // The secret as the service's rules allow it, and any copies its provider needs.
  private secret(service: ServiceDef, value: unknown): [string, Record<string, string>?] {
    const { web } = service.spec
    if (!web) return [secret(value, service)]
    const password = webPassword(value)
    return [password, { [web.jsonVariable]: jsonCopy(password) }]
  }

  // Two logins to one account would be two passwords for it.
  private sameLogin(web: WebLogin, except?: string) {
    return this.items().some(i => i.id !== except && i.web?.signin === web.signin && i.web.user === web.user)
  }

  async add(data: unknown) {
    only(data, ["service", "host", "port", "fields", "key", "pin", "web"])
    // With one adapter the service may be omitted.
    const service = data.service === undefined && this.adapters.length === 1 ? this.adapters[0]
      : this.adapter(typeof data.service === "string" ? data.service : "")
    if (!!data.web !== !!service.spec.web) throw new Failure(400)
    const web = data.web ? webLogin(data.web) : undefined
    const destination = web ? { ...hostPort(new URL(web.start).host), fields: {}, web } : this.destination(service, data, true)
    const [key, copies] = this.secret(service, data.key)
    if (web && this.sameLogin(web)) throw new Failure(409)
    // One item per destination and field set: a duplicate would be a second key for one console.
    if (!web && this.items().some(i => i.service === service.id && i.host === destination.host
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
        ...this.pinned(service, data.pin), revision: randomUUID(), created: at, updated: at, openshell: "", mismatch: true }
      this.store.vault(id, pending, at, "adding", "pending")
      let created = false
      try {
        await this.openRelay(pending)
        await this.runtime.storeCredential!(provider, key, false, service.spec.profile, service.spec.variable, copies)
        created = true
        const item = { ...pending, ...await this.recorded(service, pending), mismatch: undefined, updated: this.now() }
        this.store.vault(id, item, this.now(), "added", "ok")
        return this.public(item)
      } catch {
        // Delete only a provider this call created and confirm it is gone. Otherwise keep the
        // blocked item, so the owner sees it and can remove it.
        await this.relay?.close(id)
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
    const item = this.get(id)
    const service = this.adapter(item.service)
    const [key, copies] = this.secret(service, data.key)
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
        await this.runtime.storeCredential!(item.provider, key, true, service.spec.profile, service.spec.variable, copies)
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
      await this.relay?.close(id)
      this.picked.delete(id)
      this.store.vault(id, undefined, this.now(), "removed", "ok")
      this.changed(id)
      return { removed: id }
    } finally {
      this.busy.delete(id)
    }
  }

  // The owner picks the item's fields, or changes them. Like a new key, it starts a new revision.
  async setFields(id: string, data: unknown) {
    only(data, ["fields"])
    const item = this.get(id)
    const service = this.adapter(item.service)
    const { fields } = this.destination(service, { host: item.host, port: item.port, fields: data.fields })
    if (this.items().some(i => i.id !== id && i.service === item.service && i.host === item.host
        && i.port === item.port && digest(i.fields) === digest(fields))) throw new Failure(409)
    this.claim(id, "fields", item)
    try {
      this.invalidate(item)
      // Names the device listed for the chosen values, so the owner sees "Front door", not an ID.
      const picked = this.picked.get(id)
      const names: Record<string, string> = {}
      for (const [k, v] of Object.entries(fields)) {
        const name = (picked?.field === k ? picked.options.find(o => o.id === v)?.label : undefined)
          ?? (item.fields[k] === v ? item.names?.[k] : undefined)
        if (name) names[k] = name
      }
      // A new revision is checked again; the check also reads the lists per-request values come from.
      const next = { ...item, fields, names, revision: randomUUID(), updated: this.now(), test: undefined, lists: undefined }
      this.store.vault(id, next, this.now(), "fields_set", "ok")
      this.changed(id)
      return this.public(next)
    } finally {
      this.busy.delete(id)
    }
  }

  // The owner changes a website login: its name, addresses, user name, or the websites it may use. All but
  // the password. Like new fields, it starts a new revision, so requests made before it cannot pass.
  async setLogin(id: string, data: unknown) {
    only(data, ["web"])
    const item = this.get(id)
    if (!item.web) throw new Failure(400)
    const web = webLogin(data.web)
    if (this.sameLogin(web, id)) throw new Failure(409)
    this.claim(id, "login", item)
    try {
      this.invalidate(item)
      const next = { ...item, ...hostPort(new URL(web.start).host), web, revision: randomUUID(), updated: this.now(), test: undefined }
      this.store.vault(id, next, this.now(), "login_changed", "ok")
      this.changed(id)
      return this.public(next)
    } finally {
      this.busy.delete(id)
    }
  }

  // A grant's own sign-in says as much about the login as a check does. A success is noted only when it is news.
  signedIn(id: string, revision: string, outcome: SigninResult) {
    const item = this.items().find(i => i.id === id)
    if (!item?.web || item.revision !== revision || (outcome.result === "ok" && item.test?.result === "ok")) return
    this.store.vault(id, { ...item, test: { at: this.now(), ...outcome } }, this.now(), "tested", outcome.result)
  }

  // The owner checked the device's current certificate and trusts it. Open grants close.
  async trust(id: string, data: unknown) {
    only(data, ["pin"])
    const pin = pinValue(data.pin)
    const item = this.get(id)
    if (!item.pin || !this.relay) throw new Failure(400)
    this.claim(id, "trust", item)
    try {
      this.invalidate(item)
      const next: VaultItem = { ...item, pin, pinFailed: undefined, revision: randomUUID(), updated: this.now(), test: undefined }
      await this.openRelay(next)
      this.store.vault(id, next, this.now(), "trusted", "ok")
      this.changed(id)
      return this.public(next)
    } catch (error) {
      if (error instanceof Failure) throw error
      throw new Failure(502)
    } finally {
      this.busy.delete(id)
    }
  }

  // Read one pick list with the item's key, through OpenShell. A reply proves the key works, so it
  // also counts as the item's test.
  choices(id: string, data: unknown) {
    only(data, ["field"])
    const item = this.get(id)
    const service = this.adapter(item.service)
    const field = typeof data.field === "string" && Object.hasOwn(service.spec.vault!.fields, data.field)
      ? service.spec.vault!.fields[data.field] : undefined
    if (!field?.choices) throw new Failure(400)
    let path: string
    try {
      path = fill(field.choices.route.path, item.fields)
    } catch {
      throw new Failure(400)
    }
    const binding = this.binding(id, true)
    this.claim(id, "choices", item)
    const name = "pirlo-" + digest(randomUUID()).slice(0, 13)
    const fieldName = data.field as string
    this.job = (async () => {
      let picked: Picked = { field: fieldName, at: this.now(), result: "setup_failed", options: [] }
      try {
        await this.check(undefined, id)
        const reply = await this.runtime.choices!(binding, name, { method: "GET", path }, field.choices!,
          this.stepper(id, [], `Reading the ${service.title} ${field.title.toLowerCase()} list`))
        picked = { field: fieldName, at: this.now(), result: reply.result, options: options(field, reply.options) }
      } catch (error) {
        const message = error instanceof Error ? error.message : ""
        picked.result = ["Credential changed", "Credential unavailable"].includes(message) ? "changed_outside_pirlo"
          : error instanceof Error && error.name === "CleanupUnconfirmed" ? "cleanup_unconfirmed" : "setup_failed"
      }
      this.picked.set(id, picked)
      try {
        const current = this.items().find(i => i.id === id)
        if (current && picked.result === "ok")
          this.store.vault(id, { ...current, test: { at: this.now(), result: "ok" } }, this.now(), "tested", "ok")
      } catch {}
      this.steps.delete(id)
      if (picked.result === "cleanup_unconfirmed") {
        this.leftovers.set(id, new Set([...this.leftovers.get(id) ?? [], name]))
        this.busy.set(id, "cleanup")
      } else this.busy.delete(id)
    })()
    return { reading: id }
  }

  // Key hand-off: the phone names the item, the desktop page supplies its key once, within five minutes.
  openDrop(data: unknown) {
    only(data, ["service", "host", "port", "fields", "pin"])
    const service = this.adapter(typeof data.service === "string" ? data.service : "")
    if (service.spec.web) throw new Failure(400)
    const { host, port } = this.destination(service, data, true)
    if (data.pin !== undefined && (!this.relay || service.spec.vault!.hosts !== "private-ip")) throw new Failure(400)
    this.draft = { service: service.id, host, port, ...(data.pin !== undefined ? { pin: pinValue(data.pin) } : {}),
      expires: this.now() + DRAFT_SECONDS * 1000, state: "waiting" }
    return this.draft
  }

  closeDrop(data: unknown) {
    only(data, [])
    this.draft = undefined
    return { closed: true }
  }

  // What the desktop page may know: which device the key is for, and nothing once it is used.
  dropView() {
    const d = this.draft
    if (!d || d.state !== "waiting" || d.expires <= this.now()) return { waiting: null }
    const service = this.adapter(d.service)
    return { waiting: { title: service.title, host: d.host, expires: d.expires, keyLimit: keyLimit(service),
      ...(service.spec.scheme ? { scheme: service.spec.scheme } : {}) } }
  }

  async dropKey(data: unknown) {
    only(data, ["key"])
    const d = this.draft
    const key = secret(data.key, d && this.adapters.find(s => s.id === d.service))
    if (!d || d.state !== "waiting" || d.expires <= this.now()) throw new Failure(410)
    // One key, once: the hand-off is spent before OpenShell is touched.
    d.state = "saving"
    try {
      const item = await this.add({ service: d.service, host: d.host, port: d.port, key, ...(d.pin ? { pin: d.pin } : {}) })
      Object.assign(d, { state: "done", item: item.id })
      return { saved: true }
    } catch (error) {
      d.state = "failed"
      throw error
    }
  }

  // The label the device gave a per-request value, when it is on the item's list for that input.
  listed(id: string, input: string, value: string) {
    return this.items().find(i => i.id === id)?.lists?.[input]?.options.find(o => o.id === value)?.label
  }

  // Every option on an input's list, as last read from the device.
  options(id: string, input: string) {
    return this.items().find(i => i.id === id)?.lists?.[input]?.options ?? []
  }

  // The lists per-request values are checked against: one route per input that has a list.
  private listReads(id: string): ListRead[] {
    const item = this.get(id)
    return Object.entries(this.adapter(item.service).spec.inputs).flatMap(([key, input]) => input.choices
      ? [{ key, route: { method: "GET", path: fill(input.choices.route.path, item.fields) }, pick: input.choices }] : [])
  }

  // Record a step for the owner to watch, in OpenShell's and the service's own names.
  private stepper(id: string, lists: ListRead[], request?: string) {
    const service = this.adapter(this.get(id).service)
    const web = !!service.spec.web
    const order = ["start", "attach", "policy", "wait", web ? "signin" : "request", ...lists.map(l => `list:${l.key}`), "remove"]
    const list = (title = "device") => `Reading the ${service.title} ${title.toLowerCase()} list`
    return (step: Step) => {
      const text = step === "request" ? request ?? `Testing the key with ${service.title}`
        : step.startsWith("list:") ? list(service.spec.inputs[step.slice(5)]?.title) : stepName(step, web)
      this.steps.set(id, { text, n: order.indexOf(step) + 1, of: order.length })
    }
  }

  private saveLists(id: string, lists: ListRead[], raw: Record<string, unknown>) {
    const inputs = this.adapter(this.get(id).service).spec.inputs
    const saved: NonNullable<VaultItem["lists"]> = {}
    for (const l of lists) saved[l.key] = { at: this.now(), options: options(inputs[l.key], raw[l.key]) }
    const current = this.items().find(i => i.id === id)
    if (current && lists.length) this.store.vault(id, { ...current, lists: saved, updated: this.now() }, this.now(), "lists_read", "ok")
  }

  // The key check, then every list. One sandbox when the runtime offers it, otherwise one per read.
  private async checkAndList(id: string, pending: string[]): Promise<{ result: string, refused?: string[], host?: string }> {
    const binding = this.binding(id, false, true)
    if (binding.web) {
      const outcome = await this.runtime.signin!(binding, pending[0], this.stepper(id, []))
      pending.pop()
      return outcome
    }
    return { result: await this.readLists(id, binding, pending) }
  }

  private async readLists(id: string, binding: Binding, pending: string[]) {
    const lists = this.listReads(id)
    const step = this.stepper(id, lists)
    if (this.runtime.check) {
      const reply = await this.runtime.check(binding, pending[0], lists, step)
      pending.pop()
      if (reply.result === "ok") this.saveLists(id, lists, reply.lists)
      return reply.result
    }
    const result = await this.runtime.probe!(binding, pending[0], step)
    pending.pop()
    if (result !== "ok") return result
    const raw: Record<string, unknown> = {}
    for (const l of lists) {
      const name = "pirlo-" + digest(randomUUID()).slice(0, 13)
      pending.push(name)
      const reply = await this.runtime.choices!(binding, name, l.route, l.pick, s => step(s === "request" ? `list:${l.key}` : s))
      pending.pop()
      if (reply.result !== "ok") return reply.result
      raw[l.key] = reply.options
    }
    this.saveLists(id, lists, raw)
    return "ok"
  }

  // Send the adapter's read-only test request through OpenShell's own credential injection, then
  // refresh the lists per-request values are checked against.
  test(id: string, data: unknown) {
    only(data, [])
    const item = this.get(id)
    this.claim(id, "test", item)
    const name = "pirlo-" + digest(randomUUID()).slice(0, 13)
    const pending = [name]
    this.job = (async () => {
      let result = "setup_failed"
      let found: { refused?: string[], host?: string } = {}
      try {
        try {
          await this.check(undefined, id)
          ;({ result, ...found } = await this.checkAndList(id, pending))
        } catch (error) {
          const message = error instanceof Error ? error.message : ""
          result = ["Credential changed", "Credential unavailable"].includes(message) ? "changed_outside_pirlo"
            : error instanceof Error && error.name === "CleanupUnconfirmed" ? "cleanup_unconfirmed" : "setup_failed"
        }
        const current = this.items().find(i => i.id === id)
        if (current)
          this.store.vault(id, { ...current, test: { at: this.now(), result, ...found } }, this.now(), "tested", result)
      } catch {
        // A failed history write must not crash the controller. The busy state still clears below.
      } finally {
        this.steps.delete(id)
        if (result === "cleanup_unconfirmed") {
          this.leftovers.set(id, new Set([...this.leftovers.get(id) ?? [], ...pending]))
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
    // A service file that dropped a setup field (it became a per-request input, say): the item keeps
    // working without it. Like any field change this is a new revision, so older requests cannot pass.
    for (const item of this.items()) {
      const spec = this.adapters.find(s => s.id === item.service)!.spec.vault!
      const stale = Object.keys(item.fields).filter(k => !Object.hasOwn(spec.fields, k))
      if (!stale.length) continue
      const fields = Object.fromEntries(Object.entries(item.fields).filter(([k]) => !stale.includes(k)))
      const names = Object.fromEntries(Object.entries(item.names ?? {}).filter(([k]) => !stale.includes(k)))
      this.store.vault(item.id, { ...item, fields, names, revision: randomUUID(), updated: this.now() }, this.now(),
        "fields_set", "service_changed")
    }
    for (const item of this.items()) {
      try {
        await this.openRelay(item)
      } catch {
        console.error("Relay could not start for a pinned item. Grants on it are refused.")
      }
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
