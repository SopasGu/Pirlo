import { authorize, mcpProgram } from "./mcp.ts"
import { randomUUID } from "node:crypto"
import { digest, fixedResource, serviceById, services, ServiceDef, Refused, type Binding, type Scope } from "./catalog.ts"
import { Failure, Store, type Grant } from "./store.ts"
import { Vault, type ProviderRecord } from "./vault.ts"
import { Agents, type Agent } from "./agents.ts"
import type { Relay } from "./relay.ts"
import { ANY, LIST_MAX, type Choices, type RequestValue, type Route } from "./service.ts"
import { fileSummary, type RunFile } from "./files.ts"
import { SigninFailed, type SigninResult } from "./web.ts"

// Worker code limit in UTF-16 code units (JavaScript string length), matching the plugin.
export const CODE_LIMIT = 8192
// The shortest website grant worth starting: Pirlo signs in within the granted time.
const WEB_MINIMUM = 120

export interface Execution { exit: number | null, output: string, truncated: boolean, files?: RunFile[] }

export interface Runtime {
  inventory(): Promise<Map<string, string>>
  provision(grant: Grant, check: () => void, step?: (step: Step) => void): Promise<string>
  verify(grant: Grant): Promise<void>
  execute(grant: Grant, code: string): Promise<Execution>
  // With a scope, Pirlo first unbinds and detaches that scope's provider before deleting.
  remove(name: string, scope?: Scope, step?: (step: Step) => void): Promise<void>
  // Vault services only. The key passes through to OpenShell and is never returned.
  credential?(provider: string): Promise<ProviderRecord | undefined>
  storeCredential?(provider: string, key: string, update: boolean, profile: string, variable: string,
    copies?: Record<string, string>): Promise<void>
  deleteCredential?(provider: string): Promise<void>
  probe?(binding: Binding, name: string, step?: (step: Step) => void): Promise<string>
  // Website logins only: sign in once in a throwaway sandbox and say how it went.
  signin?(binding: Binding, name: string, step?: (step: Step) => void): Promise<SigninResult>
  // One read of a pick list: an outcome like probe's, and [value, name] pairs when it worked.
  choices?(binding: Binding, name: string, route: Route, pick: Choices, step?: (step: Step) => void): Promise<{ result: string, options?: unknown }>
  // The key check and then every list in one sandbox. Without it, each read gets a sandbox of its own.
  check?(binding: Binding, name: string, lists: ListRead[], step?: (step: Step) => void): Promise<{ result: string, lists: Record<string, unknown> }>
}

// What a sandbox is doing, for the owner to watch. Checks add their requests; grants add the key
// check before and the policy verification after; removal has its own two.
export type Step = "confirm" | "start" | "attach" | "policy" | "wait" | "verify" | "request" | "remove" | "unbind" | "delete"
  | "signin" | "detach" | `list:${string}`
const stepNames: Record<string, string> = {
  confirm: "Confirming the key in OpenShell", start: "Starting an OpenShell sandbox",
  attach: "Attaching the key as an OpenShell provider", policy: "Applying the OpenShell policy",
  wait: "Waiting for OpenShell to bind the key", verify: "Verifying the OpenShell policy",
  remove: "Removing the OpenShell sandbox", unbind: "Detaching the key from the sandbox", delete: "Deleting the OpenShell sandbox",
  signin: "Signing in to the website in the sandbox's browser", detach: "Detaching the password with OpenShell",
}
// A website login's secret is a password, and the owner should read it that way.
export const stepName = (step: Step, web = false) => web ? (stepNames[step] ?? "").replace("the key", "the password") : stepNames[step] ?? ""
export interface StepView { text: string, n: number, of: number }
export interface ListRead { key: string, route: Route, pick: Choices }

export function fields(data: unknown, names: string[]): asserts data is Record<string, unknown> {
  if (!data || typeof data !== "object" || Array.isArray(data)
      || Object.keys(data).some(key => !names.includes(key))) throw new Failure(400)
}

function label(value: unknown, purpose = false, resource = false) {
  const pattern = purpose ? /^[^\p{C}]{1,160}$/u : resource ? /^(service:[a-z][a-z0-9_-]{0,62}|[0-9a-f-]{36})$/
    : /^[a-zA-Z0-9_.-]{1,64}$/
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
  // What each grant's sandbox is doing now, while it is set up or removed.
  steps = new Map<string, StepView>()
  executing = new Set<string>()
  vault?: Vault
  // Paired mode only. Legacy lab tokens and paired gateways never share a controller.
  agents?: Agents
  relay?: Relay

  // Called when a request waits for the owner, such as to alert their phone.
  requested?: (g: Grant) => void

  constructor(store: Store, runtime: Runtime, now = Date.now, paired = false, relay?: Relay) {
    this.store = store
    this.runtime = runtime
    this.now = now
    this.relay = relay
    if (paired) this.agents = new Agents(store, () => this.now(), () => this.enforce())
    if (services.some(s => s.spec.vault)) this.enableVault()
  }

  // The Vault exists once any service has a vault section, including one the owner registers later.
  enableVault(): Vault {
    return this.vault ??= new Vault(this.store, this.runtime, () => this.now(), () => this.store.all(), item => {
      for (const g of this.store.all())
        if (["approved", "provisioning", "active"].includes(g.state) && g.scope.credential?.item === item)
          this.close(g.id, "credential_changed")
      // A removed item takes the owner's rules for it along.
      if (!this.store.vaultItems().some(i => i.id === item)) this.agents?.dropResource(item)
    }, undefined, this.relay)
  }

  // Whether the owner's rules still allow this grant. Every step that could use access asks again.
  permits(g: Grant) {
    return !this.agents || this.agents.permits(g)
  }

  // After a policy change: pending requests the rules no longer allow are denied, live grants closed.
  enforce() {
    if (!this.agents) return
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (this.permits(g)) continue
      if (g.state === "requested") this.store.save({ ...g, state: "denied", reason: "policy_changed" }, this.now(), "controller")
      else if (["approved", "provisioning", "active"].includes(g.state)) this.close(id, "policy_changed")
    }
  }

  // A trusted terminal event for one session: its pending requests are denied and its grants released.
  endSession(client: string) {
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (g.client !== client) continue
      if (g.state === "requested") this.store.save({ ...g, state: "denied", reason: "session_ended" }, this.now(), "client")
      else if (["approved", "provisioning", "active"].includes(g.state)) this.close(id, "released")
    }
  }

  // Every resource with its service and operations, for the owner's policy grid.
  resources() {
    const fixed = services.filter(s => s.fixed).map(s => ({ resource: fixedResource(s.id), service: s.id, title: s.title,
      label: s.fixed!.host, operations: s.operations }))
    // An item whose fields are still to be picked cannot be granted, so it has no rules yet.
    const items = (this.vault?.items() ?? []).filter(i => !this.vault!.missing(i).length).map(i => ({
      resource: i.id, service: i.service, title: i.web?.title ?? serviceById(i.service).title,
      label: i.web ? [i.web.start.split("/")[2], i.web.user].join(" · ") : [i.host, ...Object.entries(i.fields).map(([k, v]) => i.names?.[k] ?? v)].join(" · "),
      operations: serviceById(i.service).operations }))
    return [...fixed, ...items]
  }

  // The owner sets one agent × resource × operation cell.
  setRule(data: unknown) {
    if (!this.agents) throw new Failure(404)
    fields(data, ["agent", "resource", "operation", "mode", "seconds", "hours", "revision"])
    const resource = this.resources().find(r => r.resource === data.resource)
    if (!resource || typeof data.operation !== "string" || !Object.hasOwn(resource.operations, data.operation))
      throw new Failure(404)
    return this.agents.setRule(data, resource.operations[data.operation].maxSeconds)
  }

  // One tap after adding a key: the agent may ask for each read-only operation on it. Cells the
  // owner already set stay as they are. Nothing is granted until the owner approves a request.
  starterRules(data: unknown) {
    if (!this.agents) throw new Failure(404)
    fields(data, ["agent", "resource"])
    const resource = this.resources().find(r => r.resource === data.resource)
    if (!resource) throw new Failure(404)
    const reads = Object.entries(resource.operations).filter(([, op]) => !op.mcp
      && op.routes.every(r => ["GET", "HEAD", "OPTIONS"].includes(r.method)))
    if (!reads.length) throw new Failure(400)
    return reads.filter(([id]) => !this.agents!.rule(String(data.agent), resource.resource, id)).map(([id, op]) =>
      this.agents!.setRule({ agent: data.agent, resource: resource.resource, operation: id, mode: "ask",
        seconds: Math.min(serviceById(resource.service).usual, op.maxSeconds), revision: "" }, op.maxSeconds))
  }

  // The destination every new or approved grant on a resource must match.
  binding(resource: string): Binding {
    if (resource.startsWith("service:")) {
      const fixed = services.find(s => fixedResource(s.id) === resource)?.fixed
      if (!fixed) throw new Failure(404)
      return fixed
    }
    if (!this.vault) throw new Failure(404)
    return this.vault.binding(resource)
  }

  // A request that names no resource: the only one there is (the lab's single-service setup).
  defaultResource() {
    if (services.length !== 1) throw new Failure(400)
    return services[0].fixed ? fixedResource(services[0].id) : this.vault!.only().id
  }

  // The scope a grant would have now. A grant whose recorded scope differs must not proceed.
  currentScope(g: Grant) {
    return serviceById(g.scope.serviceId).scope(g.scope.operation, this.binding(g.scope.resource), g.scope.values)
  }

  // A request's per-request values: right format, and on the device's own list when the input has one.
  // Returns the display names the owner sees. Unknown values are refused, never guessed.
  private checkValues(resource: string, operation: string, raw: unknown) {
    const service = serviceById(this.binding(resource).service)
    let values: Record<string, RequestValue>
    try {
      values = service.values(operation, raw)
    } catch (error) {
      throw new Failure(400, error instanceof Refused ? error.message : undefined)
    }
    const names: Record<string, string> = {}
    for (const [k, v] of Object.entries(values)) {
      if (!service.inputs[k].choices) continue
      // Any value of a listed input means every option on the device's list, each opened exactly.
      if (v === ANY) {
        const all = this.vault?.options(resource, k) ?? []
        if (!all.length) throw new Failure(422, `The device's list for ${k} is empty. Ask the owner to tap Check on that key in Pirlo.`)
        if (all.length > LIST_MAX) throw new Failure(400, `${k} has more than ${LIST_MAX} options, so "*" cannot cover them: name up to ${LIST_MAX} option ids.`)
        values[k] = all.length === 1 ? all[0].id : all.map(o => o.id)
      }
      const each = ([] as string[]).concat(values[k])
      const labels = each.map(one => this.vault?.listed(resource, k, one))
      if (labels.some(l => l === undefined)) throw new Failure(422, `A value in ${k} is not on the device's list: use an option id `
        + `from pirlo_list_access. If the one the user means is missing, ask them to tap Check on that key in Pirlo.`)
      names[k] = labels.join(", ")
    }
    try {
      service.bounded(operation, values)
    } catch (error) {
      throw new Failure(400, error instanceof Refused ? error.message : undefined)
    }
    return { values, names }
  }

  // A grant whose credential changed since approval must not reach OpenShell again.
  private async unchanged(g: Grant) {
    if (!this.vault) return true
    try {
      await this.vault.check(g)
      return true
    } catch {
      return false
    }
  }

  request(data: unknown, client = "lab", agent?: Agent) {
    // Paired mode admits only enrolled agents, and legacy mode only legacy clients.
    if (!!this.agents !== !!agent) throw new Failure(403)
    fields(data, ["agent", "task", "purpose", "seconds", "operation", "resource", "values"])
    const asserted = { agent: label(data.agent), task: label(data.task), purpose: label(data.purpose, true) }
    const operation = label(data.operation)
    const resource = data.resource === undefined ? this.defaultResource() : label(data.resource, false, true)
    const binding = this.binding(resource)
    const service = serviceById(binding.service)
    if (!Object.hasOwn(service.operations, operation)) throw new Failure(400)
    const rule = agent && this.agents!.rule(agent.id, resource, operation)
    // Never refuses. An undecided cell may be asked for the first time while the owner allows it.
    if (agent && (rule ? rule.mode === "never" : !this.agents!.firstAsk())) throw new Failure(403)
    const first = !!agent && !rule
    // One first-time request per cell waits at a time, so an agent cannot pile them up.
    if (first && this.store.pendingIds().some(id => {
      const p = this.status(id)
      return p.state === "requested" && p.policy?.mode === "first" && p.policy.agent === agent!.id
        && p.scope.resource === resource && p.scope.operation === operation
    })) throw new Failure(429)
    const { values, names } = this.checkValues(resource, operation, data.values)
    const limit = Math.min(service.operations[operation].maxSeconds, rule?.seconds ?? Infinity)
    // An Automatic rule about to end asks instead, so no automatic grant is cut to almost nothing. A request for
    // a list of values or any value always asks: an Automatic rule covers one value at a time.
    const mode = first ? "first" as const : rule?.mode === "auto" && rule.expires! > this.now() + 5000
      && !ServiceDef.broad(values) ? "auto" as const : "ask" as const
    if (binding.web && typeof data.seconds === "number" && data.seconds < Math.min(WEB_MINIMUM, limit))
      throw new Failure(400, `Signing in takes up to a minute of the time you ask for: request at least ${Math.min(WEB_MINIMUM, limit)} seconds.`)
    const request = { client, asserted, requestedSeconds: seconds(data.seconds, limit),
      scope: service.scope(operation, binding, values), ...(agent ? { policy: { agent: agent.id, mode } } : {}),
      ...(Object.keys(names).length ? { names } : {}) }
    const old = this.store.byTask(request.client, asserted.task)
    if (old) {
      if (digest([old.asserted, old.requestedSeconds, old.scope]) !== digest([asserted, request.requestedSeconds, request.scope]))
        throw new Failure(409)
      return this.status(old.id)
    }
    const id = randomUUID()
    // OpenShell routed names are limited to 19 characters. Names are not credentials.
    const record = { ...request, id, sandbox: "pirlo-" + digest(id).slice(0, 13), decisionDue: this.now() + 120_000 }
    const saved = this.store.save({ ...record, state: "requested", revision: digest(record) }, this.now(), "client")
    // Automatic: Pirlo approves at once, for no longer than the rule lasts.
    if (mode === "auto" && rule) return this.approve(saved, saved.requestedSeconds, "policy", rule.expires!)
    // Waiting for the owner: tell their devices. An alert that fails never blocks the request.
    try {
      this.requested?.(saved)
    } catch {}
    return saved
  }

  assigned(id: string, client: string) {
    if (this.store.get(id).client !== client) throw new Failure(404)
    return this.status(id)
  }

  async execute(id: string, client: string, data: unknown) {
    const grant = this.assigned(id, client)
    const { mcp, header, scheme, variable } = grant.scope
    let code: string
    if (mcp) {
      fields(data, ["arguments"])
      const args = authorize(mcp.rule, data.arguments)
      code = mcpProgram({ host: mcp.host, port: mcp.port, path: mcp.path, header, scheme, variable }, [mcp.rule], args)
    } else {
      fields(data, ["code"])
      if (typeof data.code !== "string" || !data.code.trim() || data.code.length > CODE_LIMIT || data.code.includes("\0"))
        throw new Failure(400)
      code = data.code
    }
    if (grant.state !== "active") throw new Failure(409)
    // One run at a time per grant: a second while one runs is told to wait, not that the grant ended.
    if (this.executing.has(id)) throw new Failure(423)
    this.executing.add(id)
    try {
      if (!this.permits(this.store.get(id))) {
        this.close(id, "policy_changed")
        throw new Failure(409)
      }
      if (!await this.unchanged(grant)) {
        this.close(id, "credential_changed")
        throw new Failure(409)
      }
      try {
        await this.runtime.verify(grant)
      } catch {
        this.close(id, "verification_failed")
        throw new Failure(409)
      }
      if (this.status(id).state !== "active") throw new Failure(409)
      const result = await this.runtime.execute(grant, code)
      // Record every run, including one whose output is withheld because the grant closed.
      this.store.executed(id, this.now(), "exit " + result.exit + fileSummary(result.files ?? []))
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

  // For a first-time request, the owner's answer can be kept: approving keeps Ask, so the agent asks
  // again next time; "never" with a denial hides the cell from the agent and refuses it.
  decide(id: string, data: unknown) {
    fields(data, ["revision", "decision", "seconds", "remember"])
    const g = this.status(id)
    if (g.state !== "requested" || data.revision !== g.revision) throw new Failure(409)
    const first = g.policy?.mode === "first"
    const remember = data.remember
    if (remember !== undefined && (!first || remember !== (data.decision === "approve" ? "ask" : "never"))) throw new Failure(400)
    const keep = (mode: "ask" | "never") => this.agents!.remember(g.policy!.agent, g.scope.resource, g.scope.operation, mode,
      Math.min(Math.max(g.requestedSeconds, serviceById(g.scope.serviceId).usual), serviceById(g.scope.serviceId).operations[g.scope.operation].maxSeconds))
    if (data.decision === "deny" && data.seconds === undefined) {
      const denied = this.store.save({ ...g, state: "denied" }, this.now(), "owner")
      if (remember === "never") keep("never")
      return denied
    }
    if (data.decision !== "approve") throw new Failure(400)
    const duration = seconds(data.seconds === undefined ? g.requestedSeconds : data.seconds, g.requestedSeconds)
    if (!this.permits(g)) throw new Failure(409)
    const approved = this.approve(g, duration, "owner")
    if (remember === "ask") keep("ask")
    return approved
  }

  private approve(g: Grant, duration: number, actor: "owner" | "policy", until = Infinity) {
    let current
    try {
      current = this.currentScope(g)
    } catch {
      throw new Failure(409)
    }
    if (digest(g.scope) !== digest(current)) throw new Failure(409)
    const at = this.now()
    if (at >= g.decisionDue) throw new Failure(409)
    const approved = this.store.save({ ...g, state: "approved", deadline: Math.min(at + duration * 1000, until) }, at, actor)
    this.schedule(g.id)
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

  private stepper(id: string, order: Step[]) {
    const web = !!this.store.get(id).scope.web
    return (step: Step) => this.steps.set(id, { text: stepName(step, web), n: order.indexOf(step) + 1, of: order.length })
  }

  private async run(id: string) {
    try {
      await this.runSteps(id)
    } finally {
      this.steps.delete(id)
    }
  }

  private async runSteps(id: string) {
    const initial = this.status(id)
    if (initial.state === "approved") {
      const grant = this.store.save({ ...initial, state: "provisioning" }, this.now(), "controller")
      const check = () => {
        const now = this.status(id)
        if (now.state !== "provisioning") throw new Error("Activation cancelled")
        if (!this.permits(now)) {
          this.close(id, "policy_changed")
          throw new Error("Policy changed")
        }
      }
      const step = this.stepper(id, ["confirm", "start", "attach", "policy", "wait",
        ...(grant.scope.web ? ["signin", "detach"] as const : []), "verify"])
      const signedIn = (outcome: SigninResult) => {
        const { item, revision } = grant.scope.credential!
        this.vault?.signedIn(item, revision, outcome)
      }
      try {
        step("confirm")
        if (!await this.unchanged(grant)) {
          if (this.status(id).state === "provisioning") this.close(id, "credential_changed")
          throw new Error("Credential changed")
        }
        check()
        const runtimeId = await this.runtime.provision(grant, check, step)
        if (grant.scope.web) signedIn({ result: "ok", refused: [] })
        check()
        const assigned = { ...grant, runtimeId }
        step("verify")
        await this.runtime.verify(assigned)
        check()
        this.store.save({ ...assigned, state: "active" }, this.now(), "controller")
      } catch (error) {
        if (error instanceof Error && error.name === "RuntimeFailure") console.error(error.message)
        if (error instanceof SigninFailed) signedIn(error.outcome)
        if (this.status(id).state === "provisioning")
          this.close(id, error instanceof SigninFailed ? "signin_" + error.outcome.result : "activation_failed")
      }
    }
    const g = this.store.get(id)
    if (g.state !== "closing" && g.state !== "cleanup_unconfirmed") return
    try {
      await this.runtime.remove(g.sandbox, g.scope, this.stepper(id, ["unbind", "delete"]))
    } catch {
      if (g.state !== "cleanup_unconfirmed")
        this.store.save({ ...g, state: "cleanup_unconfirmed" }, this.now(), "controller")
      console.error("Cleanup unconfirmed for grant", id)
      return
    }
    this.store.save({ ...g, state: "closed" }, this.now(), "controller")
  }

  tick() {
    this.vault?.tick()
    this.agents?.lapse()
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (["closing", "cleanup_unconfirmed"].includes(g.state)) this.schedule(id)
    }
  }

  async idle() {
    while (this.jobs.size) await Promise.all([...this.jobs.values()])
  }

  async recover() {
    await this.vault?.reconcile()
    // A resource that is gone takes its rules along elsewhere; here, operations a service file dropped.
    const resources = new Map(this.resources().map(r => [r.resource, r.operations]))
    this.agents?.dropStale((resource, operation) => !resources.has(resource) || Object.hasOwn(resources.get(resource)!, operation))
    this.agents?.lapse()
    const live = await this.runtime.inventory()
    for (const id of this.store.pendingIds()) {
      const g = this.status(id)
      if (g.state === "closing" || g.state === "cleanup_unconfirmed") this.schedule(g.id)
      if (["approved", "provisioning"].includes(g.state)) this.close(g.id, "interrupted")
      if (g.state === "active") {
        try {
          // A grant recorded before an upgrade has another scope shape: it fails here and closes.
          if (live.get(g.sandbox) !== g.runtimeId || digest(g.scope) !== digest(this.currentScope(g))
              || !this.permits(g) || !await this.unchanged(g))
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
