import { createHash, randomBytes, randomInt, randomUUID } from "node:crypto"
import { digest } from "./catalog.ts"
import { Failure, type Grant, type Store } from "./store.ts"

// Paired mode: who may ask for what.
//
// Trust boundary. The owner pairs a gateway (an OpenClaw plugin) with a short-lived code. From
// then on the gateway's token is trusted to say which of its configured agents is asking, and in
// which session. Pirlo never takes an identity from the model: the plugin reads the agent and
// session from its runtime, not from tool input. A compromised gateway can act as any of its own
// agents, but never as another gateway's, and never beyond the rules the owner set for them.

// A cell with no rule is undecided: when the owner allows first-time asks, the agent may request it
// and the owner's answer becomes the rule. Never is a stored answer that hides and refuses the cell.
export type Mode = "ask" | "auto" | "never"
export interface Gateway { id: string, name: string, created: number, revoked?: number }
export interface Agent { id: string, gateway: string, name: string, created: number, removed?: number }
export interface Rule {
  agent: string, resource: string, operation: string, mode: Mode,
  // The longest grant this rule allows, in seconds. Never above the operation's own limit. 0 for Never.
  seconds: number,
  // Automatic only: when it ends. A grant it issues never outlives it.
  expires?: number,
  // Set when an Automatic rule reached its end and fell back to Ask.
  lapsed?: number,
  revision: string, updated: number,
}

export const PAIRING_SECONDS = 300
export const AUTOMATIC_HOURS = [1, 8, 24, 168]
// Codes use letters and digits that do not look alike. 12 of them carry 60 bits.
const ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
const FAILED_PAIRINGS = 10
const hash = (s: string) => createHash("sha256").update(s).digest("hex")
const name = /^[a-zA-Z0-9_.-]{1,64}$/

export type AuditEntry = { seq: number, at: number, actor: string, action: string, subject: string,
  detail: Record<string, any> | null, agentName: string | null, gatewayName: string | null }

export class Agents {
  store: Store
  now: () => number
  // Called after anything that may take access away, so live grants are rechecked at once.
  changed: () => void
  failures = 0

  constructor(store: Store, now: () => number, changed: () => void) {
    this.store = store
    this.now = now
    this.changed = changed
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS pairings (code TEXT PRIMARY KEY, expires INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS gateways (id TEXT PRIMARY KEY, token TEXT NOT NULL UNIQUE, record TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agents (
        id TEXT PRIMARY KEY, gateway TEXT NOT NULL, name TEXT NOT NULL, removed INTEGER, record TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS agents_enrolled ON agents(gateway, name) WHERE removed IS NULL;
      CREATE TABLE IF NOT EXISTS rules (
        agent TEXT NOT NULL, resource TEXT NOT NULL, operation TEXT NOT NULL, record TEXT NOT NULL,
        PRIMARY KEY (agent, resource, operation)
      );
      CREATE TABLE IF NOT EXISTS audit (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL,
        subject TEXT NOT NULL, detail TEXT
      );
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TRIGGER IF NOT EXISTS audit_update BEFORE UPDATE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS audit_delete BEFORE DELETE ON audit BEGIN SELECT RAISE(ABORT, 'append only'); END;
    `)
  }

  private tx<T>(work: () => T): T {
    this.store.db.exec("BEGIN")
    try {
      const result = work()
      this.store.db.exec("COMMIT")
      return result
    } catch (err) {
      this.store.db.exec("ROLLBACK")
      throw err
    }
  }

  private audit(actor: string, action: string, subject: string, detail?: unknown) {
    this.store.db.prepare("INSERT INTO audit VALUES (NULL, ?, ?, ?, ?, ?)")
      .run(this.now(), actor, action, subject, detail === undefined ? null : JSON.stringify(detail))
  }

  // The owner asks for a code to type into the plugin. Only its hash is kept.
  pairing() {
    const code = Array.from({ length: 12 }, () => ALPHABET[randomInt(ALPHABET.length)]).join("")
    const expires = this.now() + PAIRING_SECONDS * 1000
    this.tx(() => {
      this.store.db.prepare("DELETE FROM pairings WHERE expires <= ?").run(this.now())
      this.store.db.prepare("INSERT INTO pairings VALUES (?, ?)").run(hash(code), expires)
      this.audit("owner", "pairing_created", "pairing", { expires })
    })
    return { code: code.match(/.{4}/g)!.join("-"), expires }
  }

  // The plugin trades a code for a gateway token. A code works once, and only until it expires.
  pair(data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Failure(400)
    const { code, name: label, ...rest } = data as Record<string, unknown>
    if (Object.keys(rest).length || typeof code !== "string" || typeof label !== "string" || !name.test(label))
      throw new Failure(400)
    const key = hash(code.toUpperCase().replace(/[^0-9A-Z]/g, ""))
    // A refusal commits too: the used or expired code stays gone, and so does its audit line.
    const paired = this.tx(() => {
      const row = this.store.db.prepare("SELECT expires FROM pairings WHERE code = ?").get(key)
      if (row) this.store.db.prepare("DELETE FROM pairings WHERE code = ?").run(key)
      if (!row || Number(row.expires) <= this.now()) {
        // Guessing burns every open code.
        if (++this.failures >= FAILED_PAIRINGS) {
          this.store.db.prepare("DELETE FROM pairings").run()
          this.failures = 0
        }
        this.audit("gateway", "pairing_refused", "pairing")
        return undefined
      }
      const token = randomBytes(32).toString("hex")
      const gateway: Gateway = { id: randomUUID(), name: label, created: this.now() }
      this.store.db.prepare("INSERT INTO gateways VALUES (?, ?, ?)").run(gateway.id, hash(token), JSON.stringify(gateway))
      this.audit("gateway", "paired", gateway.id, { name: label })
      return { gateway: gateway.id, token }
    })
    if (!paired) throw new Failure(403)
    return paired
  }

  // The gateway a bearer token belongs to, while it is not revoked.
  gateway(token: string): Gateway | undefined {
    if (!/^[a-f0-9]{64}$/.test(token)) return undefined
    const row = this.store.db.prepare("SELECT record FROM gateways WHERE token = ?").get(hash(token))
    const gateway = row && JSON.parse(String(row.record)) as Gateway
    return gateway && !gateway.revoked ? gateway : undefined
  }

  gateways(): Gateway[] {
    return this.store.db.prepare("SELECT record FROM gateways ORDER BY rowid").all().map(r => JSON.parse(String(r.record)))
  }

  agents(all = false): Agent[] {
    return this.store.db.prepare(`SELECT record FROM agents ${all ? "" : "WHERE removed IS NULL"} ORDER BY rowid`)
      .all().map(r => JSON.parse(String(r.record)))
  }

  agent(id: string) {
    const row = this.store.db.prepare("SELECT record FROM agents WHERE id = ?").get(id)
    return row ? JSON.parse(String(row.record)) as Agent : undefined
  }

  // The enrolled agent a gateway names. Unknown or removed names get nothing.
  enrolled(gateway: Gateway, agentName: string) {
    if (!name.test(agentName)) throw new Failure(400)
    const row = this.store.db.prepare("SELECT record FROM agents WHERE gateway = ? AND name = ? AND removed IS NULL")
      .get(gateway.id, agentName)
    if (!row) throw new Failure(403)
    return JSON.parse(String(row.record)) as Agent
  }

  // The plugin reports the agents its runtime has configured. New ones are enrolled with no access;
  // ones that are gone are removed with their rules. One that comes back is a new enrollment.
  sync(gateway: Gateway, data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).join() !== "agents")
      throw new Failure(400)
    const names = (data as { agents: unknown }).agents
    if (!Array.isArray(names) || names.length > 100 || names.some(n => typeof n !== "string" || !name.test(n))
        || new Set(names).size !== names.length) throw new Failure(400)
    const removed = this.tx(() => {
      const current = this.agents().filter(a => a.gateway === gateway.id)
      for (const n of names as string[]) {
        if (current.some(a => a.name === n)) continue
        const agent: Agent = { id: randomUUID(), gateway: gateway.id, name: n, created: this.now() }
        this.store.db.prepare("INSERT INTO agents VALUES (?, ?, ?, NULL, ?)")
          .run(agent.id, agent.gateway, agent.name, JSON.stringify(agent))
        this.audit("gateway", "agent_enrolled", agent.id, { gateway: gateway.id, name: n })
      }
      const gone = current.filter(a => !names.includes(a.name))
      for (const a of gone) this.dropAgent(a, "gateway")
      return gone.length
    })
    if (removed) this.changed()
    return this.agents().filter(a => a.gateway === gateway.id).map(a => ({ name: a.name, enrollment: a.id }))
  }

  private dropAgent(agent: Agent, actor: string) {
    const removed = { ...agent, removed: this.now() }
    this.store.db.prepare("UPDATE agents SET removed = ?, record = ? WHERE id = ?")
      .run(removed.removed, JSON.stringify(removed), agent.id)
    this.store.db.prepare("DELETE FROM rules WHERE agent = ?").run(agent.id)
    this.audit(actor, "agent_removed", agent.id, { gateway: agent.gateway, name: agent.name })
  }

  removeAgent(id: string) {
    const agent = this.agent(id)
    if (!agent || agent.removed) throw new Failure(404)
    this.tx(() => this.dropAgent(agent, "owner"))
    this.changed()
  }

  // Unpairing: the token stops working and every agent behind it loses its rules.
  revoke(id: string) {
    const row = this.store.db.prepare("SELECT record FROM gateways WHERE id = ?").get(id)
    const gateway = row && JSON.parse(String(row.record)) as Gateway
    if (!gateway || gateway.revoked) throw new Failure(404)
    this.tx(() => {
      this.store.db.prepare("UPDATE gateways SET record = ? WHERE id = ?")
        .run(JSON.stringify({ ...gateway, revoked: this.now() }), id)
      for (const a of this.agents().filter(a => a.gateway === id)) this.dropAgent(a, "owner")
      this.audit("owner", "gateway_revoked", id)
    })
    this.changed()
  }

  rule(agent: string, resource: string, operation: string): Rule | undefined {
    const row = this.store.db.prepare("SELECT record FROM rules WHERE agent = ? AND resource = ? AND operation = ?")
      .get(agent, resource, operation)
    return row ? JSON.parse(String(row.record)) : undefined
  }

  rules(): Rule[] {
    return this.store.db.prepare("SELECT record FROM rules ORDER BY agent, resource, operation").all()
      .map(r => JSON.parse(String(r.record)))
  }

  // Whether agents may request cells the owner has not decided yet. On unless the owner turns it off.
  firstAsk() {
    const row = this.store.db.prepare("SELECT value FROM settings WHERE key = 'first_ask'").get()
    return row ? row.value === "on" : true
  }

  setFirstAsk(data: unknown) {
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.keys(data).join() !== "on"
        || typeof (data as { on: unknown }).on !== "boolean") throw new Failure(400)
    const on = (data as { on: boolean }).on
    if (on === this.firstAsk()) return { on }
    this.tx(() => {
      this.store.db.prepare(`INSERT INTO settings VALUES ('first_ask', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .run(on ? "on" : "off")
      this.audit("owner", "first_ask_set", "settings", { on })
    })
    // Turning it off closes first-time grants that no rule covers.
    if (!on) this.changed()
    return { on }
  }

  // The owner sets one cell. `limit` is the operation's own maximum, checked by the caller.
  // "undecided" removes the rule, so the cell is decided the next time the agent asks.
  setRule(data: Record<string, unknown>, limit: number) {
    const { agent, resource, operation, mode, seconds, hours, revision } = data
    if (typeof agent !== "string" || typeof resource !== "string" || typeof operation !== "string") throw new Failure(400)
    const enrolled = this.agent(agent)
    if (!enrolled || enrolled.removed) throw new Failure(404)
    const current = this.rule(agent, resource, operation)
    if (revision !== (current?.revision ?? "")) throw new Failure(409)
    if (mode === "undecided") {
      if (hours !== undefined || seconds !== undefined) throw new Failure(400)
      if (current) {
        this.tx(() => {
          this.store.db.prepare("DELETE FROM rules WHERE agent = ? AND resource = ? AND operation = ?")
            .run(agent, resource, operation)
          this.audit("owner", "rule_cleared", agent, { resource, operation })
        })
        this.changed()
      }
      return null
    }
    if (mode === "never") {
      if (hours !== undefined || seconds !== undefined) throw new Failure(400)
      return this.put(agent, resource, operation, { agent, resource, operation, mode: "never" as const, seconds: 0, updated: this.now() }, "owner")
    }
    if (mode !== "ask" && mode !== "auto") throw new Failure(400)
    if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < 1 || seconds > limit) throw new Failure(400)
    // Automatic is never open-ended: the owner picks when it ends.
    if ((mode === "auto") !== (hours !== undefined)) throw new Failure(400)
    if (mode === "auto" && !AUTOMATIC_HOURS.includes(hours as number)) throw new Failure(400)
    const body = { agent, resource, operation, mode: mode as Mode, seconds, updated: this.now(),
      ...(mode === "auto" ? { expires: this.now() + (hours as number) * 3600_000 } : {}) }
    return this.put(agent, resource, operation, body, "owner")
  }

  // The owner's answer to a first-time request, kept as the cell's rule if it is still undecided.
  remember(agent: string, resource: string, operation: string, mode: "ask" | "never", seconds: number) {
    if (this.rule(agent, resource, operation)) return
    this.put(agent, resource, operation, { agent, resource, operation, mode, seconds: mode === "never" ? 0 : seconds,
      updated: this.now() }, "owner", "first_request")
  }

  private put(agent: string, resource: string, operation: string, body: Omit<Rule, "revision">, actor: string, via?: string) {
    const rule: Rule = { ...body, revision: digest([body, randomUUID()]) }
    this.tx(() => {
      this.store.db.prepare(`INSERT INTO rules VALUES (?, ?, ?, ?)
        ON CONFLICT(agent, resource, operation) DO UPDATE SET record = excluded.record`)
        .run(agent, resource, operation, JSON.stringify(rule))
      this.audit(actor, "rule_set", agent, { resource, operation, mode: rule.mode, seconds: rule.seconds, expires: rule.expires,
        ...(via ? { via } : {}) })
    })
    this.changed()
    return rule
  }

  // Rules on a Vault item go with it.
  dropResource(resource: string) {
    const gone = this.rules().filter(r => r.resource === resource)
    if (!gone.length) return
    this.tx(() => {
      this.store.db.prepare("DELETE FROM rules WHERE resource = ?").run(resource)
      for (const r of gone) this.audit("controller", "rule_cleared", r.agent, { resource, operation: r.operation })
    })
  }

  // Rules for operations a service no longer has (its file changed) go, and say so.
  dropStale(exists: (resource: string, operation: string) => boolean) {
    const gone = this.rules().filter(r => !exists(r.resource, r.operation))
    if (!gone.length) return
    this.tx(() => {
      for (const r of gone) {
        this.store.db.prepare("DELETE FROM rules WHERE agent = ? AND resource = ? AND operation = ?").run(r.agent, r.resource, r.operation)
        this.audit("controller", "rule_cleared", r.agent, { resource: r.resource, operation: r.operation, reason: "operation_removed" })
      }
    })
  }

  // Automatic rules that reached their end fall back to Ask, and say so.
  lapse() {
    const now = this.now()
    const ended = this.rules().filter(r => r.mode === "auto" && r.expires! <= now)
    if (!ended.length) return
    this.tx(() => {
      for (const r of ended) {
        const { expires: _, ...rest } = r
        const body = { ...rest, mode: "ask" as const, lapsed: now, updated: now }
        const rule = { ...body, revision: digest([body, randomUUID()]) }
        this.store.db.prepare("UPDATE rules SET record = ? WHERE agent = ? AND resource = ? AND operation = ?")
          .run(JSON.stringify(rule), r.agent, r.resource, r.operation)
        this.audit("controller", "automatic_ended", r.agent, { resource: r.resource, operation: r.operation })
      }
    })
    this.changed()
  }

  // Whether the owner's rules still allow a grant. Legacy grants carry no policy and are not judged here.
  permits(g: Grant) {
    if (!g.policy) return true
    const agent = this.agent(g.policy.agent)
    const gateway = agent && this.store.db.prepare("SELECT record FROM gateways WHERE id = ?").get(agent.gateway)
    if (!agent || agent.removed || !gateway || JSON.parse(String(gateway.record)).revoked) return false
    const rule = this.rule(agent.id, g.scope.resource, g.scope.operation)
    // A first-time grant stands while the cell is undecided and first-time asks are on, or once the
    // owner's answer became a rule that still covers it.
    if (g.policy.mode === "first" && !rule) return this.firstAsk()
    if (!rule || rule.mode === "never" || g.requestedSeconds > rule.seconds) return false
    if (g.policy.mode === "ask" || g.policy.mode === "first") return true
    // A grant issued automatically needs the rule to still be Automatic, and to outlast it.
    return rule.mode === "auto" && rule.expires! > this.now() && !!g.deadline && g.deadline <= rule.expires!
  }

  // The policy history, oldest first, with the names of the agents and gateways it mentions:
  // removed agents and revoked gateways keep their rows, so an old entry still says who it was.
  history(limit = 50) {
    const rows = this.store.db.prepare(`SELECT audit.*, agents.name AS agentName, json_extract(gateways.record, '$.name') AS gatewayName
      FROM audit LEFT JOIN agents ON agents.id = audit.subject LEFT JOIN gateways ON gateways.id = audit.subject
      ORDER BY seq DESC LIMIT ?`).all(limit) as (Omit<AuditEntry, "detail"> & { detail: string | null })[]
    return rows.reverse().map((r): AuditEntry => ({ ...r, detail: r.detail === null ? null : JSON.parse(r.detail) }))
  }
}
