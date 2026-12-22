import { DatabaseSync } from "node:sqlite"
import type { Scope } from "./catalog.ts"
import type { WebLogin } from "./web.ts"

export type State = "requested" | "denied" | "timed_out" | "approved" | "provisioning"
  | "active" | "closing" | "cleanup_unconfirmed" | "closed"

export interface Grant {
  id: string
  revision: string
  client: string
  asserted: { agent: string, task: string, purpose: string }
  sandbox: string
  scope: Scope
  requestedSeconds: number
  decisionDue: number
  state: State
  deadline?: number
  runtimeId?: string
  reason?: string
  // Paired mode: the enrolled agent that asked, and whether its rule asked the owner or issued it automatically.
  policy?: { agent: string, mode: "ask" | "auto" | "first" }
  // What the device calls the request's values when Pirlo checked them, for display only.
  names?: Record<string, string>
}

// Metadata only. Pirlo never stores, returns or logs a key: OpenShell holds it under `provider`.
export interface VaultItem {
  // `service` is the adapter's service id; `adapter` its OpenShell profile; `provider` this item's own provider.
  id: string, service: string, adapter: string, provider: string, host: string, port: number, fields: Record<string, string>,
  revision: string, created: number, updated: number,
  // `refused` and `host`: for a website login, websites its pages asked for that are not part of it.
  test?: { at: number, result: string, refused?: string[], host?: string },
  // Digest of OpenShell's provider id, type, key names and resource version when Pirlo last wrote it.
  openshell: string,
  // OpenShell's id for the provider Pirlo created. A provider with another id is never adopted.
  providerId?: string,
  // Set when OpenShell no longer matches, or a change failed part way. New grants are refused.
  mismatch?: boolean,
  // A device certificate the owner confirmed (SHA-256 of its DER), the relay port that enforces it,
  // and when the device last presented another certificate. New grants are refused until the owner
  // checks the new certificate and trusts it.
  pin?: string, relay?: number, pinFailed?: number,
  // Display names the device gave for chosen field values. Never used to reach the device.
  names?: Record<string, string>,
  // A website login, all but its password. `host` and `port` above are the website the agent starts on.
  web?: WebLogin,
  // The device's own lists for per-request inputs, read with the item's key on each check.
  lists?: Record<string, { at: number, options: { id: string, label: string }[] }>,
}

export class Store {
  db: DatabaseSync

  constructor(path: string) {
    this.db = new DatabaseSync(path)
    // One controller owns this file, including during recovery.
    this.db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS grants (
        id TEXT PRIMARY KEY, client TEXT NOT NULL, task TEXT NOT NULL,
        record TEXT NOT NULL, UNIQUE(client, task)
      );
      CREATE TABLE IF NOT EXISTS activity (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, grant_id TEXT NOT NULL,
        state TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT, deadline INTEGER
      );
      CREATE TRIGGER IF NOT EXISTS immutable_update BEFORE UPDATE ON activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS immutable_delete BEFORE DELETE ON activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TABLE IF NOT EXISTS vault (
        id TEXT PRIMARY KEY, provider TEXT NOT NULL UNIQUE, record TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS vault_activity (
        seq INTEGER PRIMARY KEY, at INTEGER NOT NULL, item TEXT NOT NULL,
        action TEXT NOT NULL, result TEXT NOT NULL
      );
      CREATE TRIGGER IF NOT EXISTS vault_immutable_update BEFORE UPDATE ON vault_activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      CREATE TRIGGER IF NOT EXISTS vault_immutable_delete BEFORE DELETE ON vault_activity
        BEGIN SELECT RAISE(ABORT, 'append only'); END;
      COMMIT;
    `)
  }

  all(): Grant[] {
    return this.db.prepare("SELECT record FROM grants").all().map(row => JSON.parse(String(row.record)))
  }

  byTask(client: string, task: string): Grant | undefined {
    const row = this.db.prepare("SELECT record FROM grants WHERE client = ? AND task = ?").get(client, task)
    return row ? JSON.parse(String(row.record)) : undefined
  }

  pendingIds() {
    return this.db.prepare(`SELECT id FROM grants
      WHERE json_extract(record, '$.state') NOT IN ('closed', 'denied', 'timed_out')`)
      .all().map(row => String(row.id))
  }

  get(id: string): Grant {
    const row = this.db.prepare("SELECT record FROM grants WHERE id = ?").get(id)
    if (!row) throw new Failure(404)
    return JSON.parse(String(row.record))
  }

  history() {
    return this.db.prepare("SELECT * FROM activity ORDER BY seq").all()
  }

  vaultItems(): VaultItem[] {
    return this.db.prepare("SELECT record FROM vault ORDER BY id").all().map(row => JSON.parse(String(row.record)))
  }

  vaultHistory() {
    return this.db.prepare("SELECT * FROM vault_activity ORDER BY seq").all()
  }

  // Record a Vault action. `item` undefined deletes the record. The event names the action and an outcome code only.
  vault(id: string, item: VaultItem | undefined, at: number, action: string, result: string) {
    this.db.exec("BEGIN")
    try {
      if (item) this.db.prepare(`INSERT INTO vault VALUES (?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET record = excluded.record`).run(id, item.provider, JSON.stringify(item))
      else if (action === "removed") this.db.prepare("DELETE FROM vault WHERE id = ?").run(id)
      this.db.prepare("INSERT INTO vault_activity VALUES (NULL, ?, ?, ?, ?)").run(at, id, action, result)
      this.db.exec("COMMIT")
    } catch (err) {
      this.db.exec("ROLLBACK")
      throw err
    }
  }

  executed(id: string, at: number, reason: string) {
    this.db.prepare("INSERT INTO activity VALUES (NULL, ?, ?, 'executed', 'client', ?, NULL)").run(at, id, reason)
  }

  // All decisions and writes are synchronous. No await between checking a
  // revision/state and committing the transition with its audit event.
  save(grant: Grant, at: number, actor: "owner" | "client" | "controller" | "policy") {
    this.db.exec("BEGIN")
    try {
      this.db.prepare(`INSERT INTO grants VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET record = excluded.record`)
        .run(grant.id, grant.client, grant.asserted.task, JSON.stringify(grant))
      this.db.prepare("INSERT INTO activity VALUES (NULL, ?, ?, ?, ?, ?, ?)")
        .run(at, grant.id, grant.state, actor, grant.reason ?? null, grant.deadline ?? null)
      this.db.exec("COMMIT")
      return grant
    } catch (err) {
      this.db.exec("ROLLBACK")
      throw err
    }
  }
}

export class Failure extends Error {
  status: number
  // Why, in words the caller can act on. Only ever fixed text and names the caller already knows.
  reason?: string
  constructor(status: number, reason?: string) {
    super("Request rejected")
    this.status = status
    if (reason) this.reason = reason
  }
}
