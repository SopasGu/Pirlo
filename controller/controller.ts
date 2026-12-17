import { randomUUID } from "node:crypto"
import { catalog, digest, scope, type Operation } from "./catalog.ts"
import { Failure, Store, type Grant } from "./store.ts"

// Worker code limit in UTF-16 code units (JavaScript string length), matching the plugin.
export const CODE_LIMIT = 8192

export interface Execution { exit: number | null, output: string, truncated: boolean }

export interface Runtime {
  inventory(): Promise<Map<string, string>>
  provision(grant: Grant, check: () => void): Promise<string>
  verify(grant: Grant): Promise<void>
  execute(grant: Grant, code: string): Promise<Execution>
  remove(name: string, operation?: Operation): Promise<void>
}

export function fields(data: unknown, names: string[]): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).some(key => !names.includes(key))) throw new Failure(400)
}

function label(value: unknown, purpose = false) {
  const pattern = purpose ? /^[^\p{C}]{1,160}$/u : /^[a-zA-Z0-9_.-]{1,64}$/
  if (typeof value !== "string" || !pattern.test(value) || !value.trim()) throw new Failure(400)
  return value
}

function seconds(value: unknown, max = 300) {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > max) throw new Failure(400)
  return value
}

export class Controller {
  store: Store
  runtime: Runtime
  now: () => number
  jobs = new Map<string, Promise<void>>()
  executing = new Set<string>()

  constructor(store: Store, runtime: Runtime, now = Date.now) {
    this.store = store
    this.runtime = runtime
    this.now = now
  }

  request(data: unknown, client = "lab") {
    fields(data, ["agent", "task", "purpose", "seconds", "operation"])
    const asserted = { agent: label(data.agent), task: label(data.task), purpose: label(data.purpose, true) }
    const operation = label(data.operation)
    if (!Object.hasOwn(catalog, operation)) throw new Failure(400)
    const request = { client, asserted, requestedSeconds: seconds(data.seconds, catalog[operation].maxSeconds),
      scope: scope(operation as Operation) }
    const old = this.store.byTask(request.client, asserted.task)
    if (old) {
      if (digest([old.asserted, old.requestedSeconds, old.scope]) !== digest([asserted, request.requestedSeconds, request.scope]))
        throw new Failure(409)
      return this.status(old.id)
    }
    const id = randomUUID()
    // OpenShell routed names are limited to 19 characters. Names are not credentials.
    const record = { ...request, id, sandbox: "pirlo-" + digest(id).slice(0, 13), decisionDue: this.now() + 120_000 }
    return this.store.save({ ...record, state: "requested", revision: digest(record) }, this.now(), "client")
  }

  assigned(id: string, client: string) {
    if (this.store.get(id).client !== client) throw new Failure(404)
    return this.status(id)
  }

  async execute(id: string, client: string, data: unknown) {
    fields(data, ["code"])
    // The code is untrusted. OpenShell's policy, not this check, limits what it can do.
    if (typeof data.code !== "string" || !data.code.trim() || data.code.length > CODE_LIMIT || data.code.includes("\0"))
      throw new Failure(400)
    const grant = this.assigned(id, client)
    if (grant.state !== "active" || this.executing.has(id)) throw new Failure(409)
    this.executing.add(id)
    try {
      try {
        await this.runtime.verify(grant)
      } catch {
        this.close(id, "verification_failed")
        throw new Failure(409)
      }
      if (this.status(id).state !== "active") throw new Failure(409)
      const result = await this.runtime.execute(grant, data.code)
      // Record every run, including one whose output is withheld because the grant closed.
      this.store.executed(id, this.now(), "exit " + result.exit)
      if (this.status(id).state !== "active") throw new Failure(409)
      return result
    } finally {
      this.executing.delete(id)
    }
  }

  status(id: string) {
    const g = this.store.get(id)
    if (g.state === "requested" && g.decisionDue <= this.now())
      return this.store.save({ ...g, state: "timed_out" }, this.now(), "controller")
    if (["approved", "provisioning", "active"].includes(g.state) && g.deadline! <= this.now())
      return this.close(id, "expired")
    return g
  }

  decide(id: string, data: unknown) {
    fields(data, ["revision", "decision", "seconds"])
    const g = this.status(id)
    if (g.state !== "requested" || data.revision !== g.revision) throw new Failure(409)
    if (data.decision === "deny" && data.seconds === undefined)
      return this.store.save({ ...g, state: "denied" }, this.now(), "owner")
    if (data.decision !== "approve") throw new Failure(400)
    const duration = seconds(data.seconds === undefined ? g.requestedSeconds : data.seconds, g.requestedSeconds)
    if (digest(g.scope) !== digest(scope(g.scope.operation))) throw new Failure(409)
    const at = this.now()
    if (at >= g.decisionDue) throw new Failure(409)
    const approved = this.store.save({ ...g, state: "approved", deadline: at + duration * 1000 }, at, "owner")
    this.schedule(id)
    return approved
  }

  close(id: string, reason: string) {
    const g = this.store.get(id)
    if (["closed", "closing", "cleanup_unconfirmed"].includes(g.state)) return g
    if (!["approved", "provisioning", "active"].includes(g.state)) throw new Failure(409)
    const actor = reason === "released" ? "client" : reason === "revoked" ? "owner" : "controller"
    const closing = this.store.save({ ...g, state: "closing", reason }, this.now(), actor)
    this.schedule(id)
    return closing
  }

  private schedule(id: string) {
    if (this.jobs.has(id)) return
    const job = Promise.resolve().then(() => this.run(id)).finally(() => this.jobs.delete(id))
    this.jobs.set(id, job)
  }

  private async run(id: string) {
    const initial = this.status(id)
    if (initial.state === "approved") {
      const grant = this.store.save({ ...initial, state: "provisioning" }, this.now(), "controller")
      const check = () => {
        if (this.status(id).state !== "provisioning") throw new Error("Activation cancelled")
      }
      try {
        const runtimeId = await this.runtime.provision(grant, check)
        check()
        const assigned = { ...grant, runtimeId }
        await this.runtime.verify(assigned)
        check()
        this.store.save({ ...assigned, state: "active" }, this.now(), "controller")
      } catch (error) {
        if (error instanceof Error && error.name === "RuntimeFailure") console.error(error.message)
        if (this.status(id).state === "provisioning") this.close(id, "activation_failed")
      }
    }
    const g = this.store.get(id)
    if (g.state !== "closing" && g.state !== "cleanup_unconfirmed") return
    try {
      await this.runtime.remove(g.sandbox, g.scope.operation)
    } catch {
      if (g.state !== "cleanup_unconfirmed")
        this.store.save({ ...g, state: "cleanup_unconfirmed" }, this.now(), "controller")
      console.error("Cleanup unconfirmed for grant", id)
      return
    }
    this.store.save({ ...g, state: "closed" }, this.now(), "controller")
  }

  tick() {
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (["closing", "cleanup_unconfirmed"].includes(g.state)) this.schedule(id)
    }
  }

  async idle() {
    while (this.jobs.size) await Promise.all([...this.jobs.values()])
  }

  async recover() {
    const live = await this.runtime.inventory()
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (g.state === "closing" || g.state === "cleanup_unconfirmed") this.schedule(g.id)
      if (["approved", "provisioning"].includes(g.state)) this.close(g.id, "interrupted")
      if (g.state === "active") {
        try {
          if (live.get(g.sandbox) !== g.runtimeId || digest(g.scope) !== digest(scope(g.scope.operation)))
            throw new Error("Assignment changed")
          await this.runtime.verify(g)
          this.status(g.id)
        } catch {
          this.close(g.id, "verification_failed")
        }
      }
      if (["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"].includes(g.state))
        live.delete(g.sandbox)
    }
    // The lab workspace reserves this exact name format for Pirlo.
    for (const name of live.keys()) {
      if (/^pirlo-[0-9a-f]{13}$/.test(name))
        await this.runtime.remove(name)
    }
    await this.idle()
  }
}
