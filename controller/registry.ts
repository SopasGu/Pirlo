import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { parse } from "yaml"
import { ServiceDef, services } from "./catalog.ts"
import { loadService } from "./service.ts"
import { plan, preview, Refused, GRANT_SECONDS, SPEC_BODY_LIMIT, WAYS } from "./openapi.ts"
import { Failure, type Store } from "./store.ts"
import { webLogin, webPassword } from "./web.ts"
import type { Controller } from "./controller.ts"

// The owner's catalog of services: native services that ship with Pirlo, and services imported from
// an OpenAPI description. Registering a service only makes it available in the Vault. It adds no
// key, creates no rule and grants no agent anything: every agent stays at Never until the owner sets
// a rule. A registered service is saved as the exact operations file the owner confirmed and is
// loaded from that saved text on every start, so a later change to a shipped file or to an uploaded
// description never changes it silently.

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex")

// Native services: reviewed operations files and OpenShell profiles in this repository.
export const NATIVE = ["protect", "network", "web"] as const
type Entry = typeof NATIVE[number]

export interface Registration {
  id: string, kind: "native" | "openapi", title: string, source: string, profile: string, created: number,
  entry?: Entry,
  // OpenAPI imports: the description's digest and the confirmed destination, for the owner's record.
  spec?: string, destination?: string,
}

function shipped(root: URL, entry: Entry) {
  const source = readFileSync(new URL(`services/${entry}/operations.yaml`, root), "utf8")
  const profile = parse(readFileSync(new URL(`services/${entry}/profile.yaml`, root), "utf8"))
  return { source, profile, service: loadService(source), revision: sha256(source) }
}

function fields(data: unknown, names: string[]): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).some(key => !names.includes(key))) throw new Failure(400)
}

export class Registry {
  store: Store
  now: () => number
  // Legacy lab worker tokens are bound to the one service the controller started with.
  locked: boolean
  root: URL
  controller?: Controller

  constructor(store: Store, now: () => number, locked = false, root = new URL("../", import.meta.url)) {
    this.store = store
    this.now = now
    this.locked = locked
    this.root = root
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS registry (id TEXT PRIMARY KEY, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS registry_activity (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, service TEXT NOT NULL, action TEXT NOT NULL, kind TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS registry_activity_update BEFORE UPDATE ON registry_activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS registry_activity_delete BEFORE DELETE ON registry_activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
    `)
    // The title as the owner saw it, so the history still names a service after it is removed.
    if (!store.db.prepare("PRAGMA table_info(registry_activity)").all().some(c => c.name === "title"))
      store.db.exec("ALTER TABLE registry_activity ADD COLUMN title TEXT")
  }

  records(): Registration[] {
    return this.store.db.prepare("SELECT record FROM registry ORDER BY rowid").all()
      .map(row => JSON.parse(String(row.record)))
  }

  history() {
    return this.store.db.prepare("SELECT * FROM registry_activity ORDER BY seq").all()
  }

  // At startup, before the controller exists, so the Vault starts with every registered service.
  // A saved service that no longer loads, or collides with a configured one, stops startup.
  load() {
    if (this.locked && this.records().length) throw new Error("Legacy worker tokens cannot run with registered services")
    for (const r of this.records()) {
      const def = new ServiceDef(loadService(r.source))
      if (def.id !== r.id || !def.spec.vault || services.some(s => s.id === def.id))
        throw new Error("Registered service " + r.id + " conflicts with the configured services")
      if (!services.includes(def)) services.push(def)
    }
    return this
  }

  attach(controller: Controller) {
    this.controller = controller
    return this
  }

  private registered(id: string) {
    return this.records().some(r => r.id === id)
  }

  view() {
    const items = this.store.vaultItems()
    const natives = NATIVE.map(entry => {
      const { service, profile, revision } = shipped(this.root, entry)
      const saved = this.records().find(r => r.kind === "native" && r.entry === entry)
      // "configured": this same service was loaded at startup. "in_use": another service has its name.
      const other = services.find(s => s.id === service.provider)
      const state = saved ? "registered" : !other ? "available"
        : JSON.stringify(other.spec) === JSON.stringify(service) ? "configured" : "in_use"
      return {
        entry, id: service.provider, title: service.title, revision, state,
        // A newer shipped file is offered, never applied: remove and add again to take it.
        update: !!saved && sha256(saved.source) !== revision,
        profile: { id: service.profile, header: service.header, variable: service.variable,
          ...(service.scheme ? { scheme: service.scheme } : {}),
          file: `services/${entry}/profile.yaml`, display: String(profile?.display_name ?? "") },
        destination: service.vault ? { hosts: service.vault.hosts, ports: service.vault.ports } : null,
        fields: service.vault?.fields ?? {},
        operations: Object.entries(service.operations).map(([id, o]) => ({ id, title: o.title,
          description: o.description, routes: o.routes, maxSeconds: o.maxSeconds })),
      }
    })
    return {
      locked: this.locked, natives,
      registered: this.records().map(r => ({ id: r.id, kind: r.kind, title: r.title, profile: r.profile,
        created: r.created, destination: r.destination ?? null, spec: r.spec ?? null,
        keys: items.filter(i => i.service === r.id).length })),
      // The ways an import can send the owner's key, and the OpenShell profile each one needs.
      importProfiles: Object.entries(WAYS).map(([auth, w]) => ({ auth, id: w.profile, header: w.header, variable: w.variable,
        file: w.profileFile, ...(w.scheme ? { scheme: w.scheme } : {}) })),
      grantSeconds: GRANT_SECONDS,
      history: this.history(),
    }
  }

  // Persist first, then publish: the service exists for the Vault only once it is saved.
  private publish(record: Registration) {
    if (this.locked || !this.controller) throw new Failure(409)
    if (services.some(s => s.id === record.id) || this.registered(record.id)) throw new Failure(409)
    const def = new ServiceDef(loadService(record.source))
    if (def.id !== record.id || !def.spec.vault) throw new Failure(400)
    const db = this.store.db
    db.exec("BEGIN")
    try {
      db.prepare("INSERT INTO registry VALUES (?, ?)").run(record.id, JSON.stringify(record))
      db.prepare("INSERT INTO registry_activity (at, service, action, kind, title) VALUES (?, ?, 'registered', ?, ?)")
        .run(this.now(), record.id, record.kind, record.title)
      db.exec("COMMIT")
    } catch (err) {
      db.exec("ROLLBACK")
      throw err
    }
    services.push(def)
    const vault = this.controller.enableVault()
    if (!vault.adapters.includes(def)) vault.adapters.push(def)
    return { registered: record.id, title: record.title }
  }

  // The owner adds a native service. The revision is the one the console showed.
  native(data: unknown) {
    fields(data, ["entry", "revision"])
    const entry = NATIVE.find(e => e === data.entry)
    if (!entry) throw new Failure(404)
    const { source, service, revision } = shipped(this.root, entry)
    if (data.revision !== revision) throw new Failure(409)
    return this.publish({ id: service.provider, kind: "native", entry, title: service.title, source,
      profile: service.profile, created: this.now() })
  }

  // The owner saves a website login. The website logins service joins the catalog with the first one, so
  // the owner does not have to add it first; the rest is one Vault item like any other.
  async login(data: unknown) {
    fields(data, ["web", "password"])
    const { service, revision } = shipped(this.root, "web")
    // Checked before anything is saved.
    webLogin(data.web)
    webPassword(data.password)
    const known = services.find(s => s.id === service.provider)
    if (known && !known.spec.web) throw new Failure(409)
    if (!known) this.native({ entry: "web", revision })
    return this.controller!.vault!.add({ service: service.provider, web: data.web, key: data.password })
  }

  // Step one: what the description offers for one way of sending the key. Never saved.
  preview(data: unknown) {
    fields(data, ["spec", "auth"])
    try {
      return preview(data.spec, data.auth)
    } catch (error) {
      if (error instanceof Refused) return { refused: error.code }
      throw error
    }
  }

  // Step two: the exact operations file the owner's choices produce, with its revision.
  review(data: unknown) {
    try {
      const result = plan(data)
      return { ...result.view, revision: result.revision }
    } catch (error) {
      if (error instanceof Refused) return { refused: error.code }
      throw error
    }
  }

  // Step three: the owner confirms that revision. Anything that changed since the review is refused.
  register(data: unknown) {
    fields(data, ["selection", "revision", "confirm"])
    if (data.confirm !== true || typeof data.revision !== "string") throw new Failure(400)
    let result
    try {
      result = plan(data.selection)
    } catch (error) {
      if (error instanceof Refused) throw new Failure(400)
      throw error
    }
    if (result.revision !== data.revision) throw new Failure(409)
    return this.publish({ id: result.id, kind: "openapi", title: result.selection.title, source: result.source,
      profile: result.service.profile, created: this.now(), spec: result.spec, destination: result.selection.base })
  }

  // Only a service with no keys left in the Vault. A configured (startup) service cannot be removed.
  remove(id: string, data: unknown) {
    fields(data, [])
    if (!this.registered(id)) throw new Failure(404)
    const vault = this.controller?.vault
    if (this.store.vaultItems().some(i => i.service === id) || vault?.busy.has("add:" + id)) throw new Failure(409)
    const db = this.store.db
    db.exec("BEGIN")
    try {
      const { kind, title } = this.records().find(r => r.id === id)!
      db.prepare("DELETE FROM registry WHERE id = ?").run(id)
      db.prepare("INSERT INTO registry_activity (at, service, action, kind, title) VALUES (?, ?, 'removed', ?, ?)")
        .run(this.now(), id, kind, title)
      db.exec("COMMIT")
    } catch (err) {
      db.exec("ROLLBACK")
      throw err
    }
    const index = services.findIndex(s => s.id === id)
    if (index >= 0) services.splice(index, 1)
    if (vault) vault.adapters = vault.adapters.filter(s => s.id !== id)
    return { removed: id }
  }

  // Owner-only routes under /v1/catalog. `read` reads the JSON body, with room for a description.
  async route(method: string | undefined, url: string, read: (limit: number) => Promise<unknown>) {
    if (method === "GET" && url === "/v1/catalog") return this.view()
    if (method !== "POST") throw new Failure(405)
    if (url === "/v1/catalog/native") return this.native(await read(4096))
    if (url === "/v1/catalog/openapi/preview") return this.preview(await read(SPEC_BODY_LIMIT))
    if (url === "/v1/catalog/openapi/review") return this.review(await read(SPEC_BODY_LIMIT))
    if (url === "/v1/catalog/openapi/register") return this.register(await read(SPEC_BODY_LIMIT))
    const remove = /^\/v1\/catalog\/([a-z][a-z0-9_-]{0,62})\/remove$/.exec(url)
    if (remove) return this.remove(remove[1], await read(4096))
    throw new Failure(404)
  }
}
