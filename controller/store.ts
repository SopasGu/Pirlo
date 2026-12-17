import { DatabaseSync } from "node:sqlite"
import type { scope } from "./catalog.ts"

export type State = "requested" | "denied" | "timed_out" | "approved" | "provisioning"
  | "active" | "closing" | "cleanup_unconfirmed" | "closed"

export interface Grant {
  id: string
  revision: string
  client: string
  asserted: { agent: string, task: string, purpose: string }
  sandbox: string
  scope: ReturnType<typeof scope>
  requestedSeconds: number
  decisionDue: number
  state: State
  deadline?: number
  runtimeId?: string
  reason?: string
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

  executed(id: string, at: number, reason: string) {
    this.db.prepare("INSERT INTO activity VALUES (NULL, ?, ?, 'executed', 'client', ?, NULL)").run(at, id, reason)
  }

  // All decisions and writes are synchronous. No await between checking a
  // revision/state and committing the transition with its audit event.
  save(grant: Grant, at: number, actor: "owner" | "client" | "controller") {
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
  constructor(status: number) {
    super("Request rejected")
    this.status = status
  }
}
