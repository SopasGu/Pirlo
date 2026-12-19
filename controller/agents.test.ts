import assert from "node:assert/strict"
import { test } from "node:test"
import { Controller, type Runtime } from "./controller.ts"
import { Failure, Store, type Grant } from "./store.ts"
import { digest } from "./catalog.ts"
import type { Agent } from "./agents.ts"

class Lab implements Runtime {
  live = new Map<string, string>()
  ids = 0
  async inventory() { return new Map(this.live) }
  async execute() { return { exit: 0, output: "ok", truncated: false } }
  async provision(g: Grant) {
    const id = "runtime-" + ++this.ids
    this.live.set(g.sandbox, id)
    return id
  }
  async verify(g: Grant) {
    if (this.live.get(g.sandbox) !== g.runtimeId) throw new Error("Unexpected policy")
  }
  async remove(name: string) { this.live.delete(name) }
}

const CAMERA = "service:camera"
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status
const HOUR = 3600_000

function fixture() {
  const runtime = new Lab()
  const store = new Store(":memory:")
  let time = 1000
  const c = new Controller(store, runtime, () => time, true)
  const agents = c.agents!
  const { gateway: id, token } = agents.pair({ code: agents.pairing().code, name: "home" })
  const gateway = agents.gateway(token)!
  assert.equal(gateway.id, id)
  const [front, patrol] = agents.sync(gateway, { agents: ["front", "patrol"] })
    .map(a => agents.agent(a.enrollment)!)
  // What the server does for one tool call: the session and call id come from the plugin's runtime.
  const ask = (agent: Agent, call: string, extra: Record<string, unknown> = {}, session = "a".repeat(64)) =>
    c.request({ operation: "front", resource: CAMERA, purpose: "Check the door", seconds: 60, ...extra,
      agent: agent.name, task: digest([agent.id, session, call]) }, client(agent, session), agent)
  const client = (agent: Agent, session = "a".repeat(64)) => "gw/" + gateway.id + "/" + agent.id + "/" + digest(session)
  const rule = (agent: Agent, mode: string, more: Record<string, unknown> = {}, operation = "front") =>
    c.setRule({ agent: agent.id, resource: CAMERA, operation, mode,
      revision: agents.rule(agent.id, CAMERA, operation)?.revision ?? "", ...more })
  return { c, runtime, store, agents, gateway, token, front, patrol, ask, client, rule,
    advance: (ms: number) => { time += ms }, now: () => time }
}

test("a pairing code works once, only briefly, and only its hash is kept", () => {
  const { c, store } = fixture()
  const agents = c.agents!
  const { code, expires } = agents.pairing()
  assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)
  assert.equal(expires, 1000 + 300_000)
  const tables = JSON.stringify(store.db.prepare("SELECT * FROM pairings").all())
  assert.ok(!tables.includes(code.replace(/-/g, "")))
  // Lower case and without dashes is the same code.
  const { token } = agents.pair({ code: code.toLowerCase().replace(/-/g, ""), name: "second" })
  assert.match(token, /^[0-9a-f]{64}$/)
  assert.ok(!JSON.stringify(store.db.prepare("SELECT * FROM gateways").all()).includes(token))
  assert.throws(() => agents.pair({ code, name: "again" }), rejected(403))
  for (const bad of [{ code }, { code, name: "a b" }, { code, name: "x", extra: 1 }, null, []])
    assert.throws(() => agents.pair(bad), rejected(400))
})

test("expired codes are refused, and repeated guessing burns every open code", () => {
  const { c, advance } = fixture()
  const agents = c.agents!
  const late = agents.pairing().code
  advance(300_000)
  assert.throws(() => agents.pair({ code: late, name: "late" }), rejected(403))
  const open = agents.pairing().code
  for (let i = 0; i < 10; i++) assert.throws(() => agents.pair({ code: "AAAA-AAAA-AAAA", name: "guess" }), rejected(403))
  assert.throws(() => agents.pair({ code: open, name: "owner" }), rejected(403))
  assert.equal(agents.history().filter(e => e.action === "pairing_refused").length, 12)
})

test("discovered agents start with no access, and the model cannot name another agent", () => {
  const { c, agents, gateway, front, patrol, ask, client } = fixture()
  // These checks are about rules; first-time asks have their own test.
  agents.setFirstAsk({ on: false })
  assert.throws(() => ask(front, "call-1"), rejected(403))
  assert.throws(() => agents.enrolled(gateway, "unknown"), rejected(403))
  assert.equal(agents.enrolled(gateway, "front").id, front.id)
  assert.throws(() => agents.sync(gateway, { agents: ["front", "front"] }), rejected(400))
  assert.throws(() => agents.sync(gateway, { agents: ["front"], extra: 1 }), rejected(400))
  // Legacy clients cannot use a paired controller.
  assert.throws(() => c.request({ operation: "front", task: "t", agent: "front", purpose: "x", seconds: 60 }), rejected(403))
  // A rule for one agent is not a rule for another.
  c.setRule({ agent: front.id, resource: CAMERA, operation: "front", mode: "ask", seconds: 60, revision: "" })
  assert.ok(ask(front, "call-2"))
  assert.throws(() => ask(patrol, "call-3"), rejected(403))
  assert.notEqual(client(front), client(patrol))
})

test("owner rules are bounded, revision checked, and Automatic always ends", () => {
  const { c, front, rule } = fixture()
  for (const bad of [{ seconds: 301 }, { seconds: 0 }, { seconds: 60, hours: 2 }, { seconds: 60, hours: 1 }])
    assert.throws(() => rule(front, bad.hours === 1 ? "ask" : "auto", bad), rejected(400))
  assert.throws(() => rule(front, "auto", { seconds: 60 }), rejected(400))
  assert.throws(() => rule(front, "always", { seconds: 60 }), rejected(400))
  assert.throws(() => c.setRule({ agent: front.id, resource: "service:other", operation: "front", mode: "ask",
    seconds: 60, revision: "" }), rejected(404))
  assert.throws(() => c.setRule({ agent: front.id, resource: CAMERA, operation: "delete", mode: "ask",
    seconds: 60, revision: "" }), rejected(404))
  const first = rule(front, "ask", { seconds: 60 })!
  assert.throws(() => c.setRule({ agent: front.id, resource: CAMERA, operation: "front", mode: "ask", seconds: 30,
    revision: "" }), rejected(409))
  const auto = rule(front, "auto", { seconds: 120, hours: 1 })!
  assert.notEqual(auto.revision, first.revision)
  assert.equal(auto.expires, 1000 + HOUR)
})

test("Ask waits for the owner; Automatic issues at once and never outlives its rule", async () => {
  const { c, front, ask, rule, advance, store } = fixture()
  rule(front, "ask", { seconds: 120 })
  assert.throws(() => ask(front, "too-long", { seconds: 121 }), rejected(400))
  const asked = ask(front, "call-1")
  assert.equal(asked.state, "requested")
  assert.deepEqual(asked.policy, { agent: front.id, mode: "ask" })
  c.decide(asked.id, { decision: "approve", revision: asked.revision })
  await c.idle()
  assert.equal(c.status(asked.id).state, "active")

  rule(front, "auto", { seconds: 300, hours: 1 })
  advance(HOUR - 60_000)
  const auto = ask(front, "call-2", { seconds: 300 })
  assert.equal(auto.state, "approved")
  // Sixty seconds remain on the rule, so the grant gets sixty seconds, not three hundred.
  assert.equal(auto.deadline, 1000 + HOUR)
  assert.equal(store.history().filter(e => e.grant_id === auto.id).map(e => e.actor).join(), "client,policy")
  await c.idle()
  // The rule ends: it falls back to Ask, visibly, and the automatic grant has already expired with it.
  advance(60_000)
  c.tick()
  await c.idle()
  assert.equal(c.status(auto.id).reason, "expired")
  const lapsed = c.agents!.rule(front.id, CAMERA, "front")!
  assert.equal(lapsed.mode, "ask")
  assert.equal(lapsed.lapsed, 1000 + HOUR)
  assert.equal(lapsed.expires, undefined)
  assert.ok(c.agents!.history().some(e => e.action === "automatic_ended"))
  assert.equal(ask(front, "call-3").state, "requested")
})

test("a downgrade closes automatic grants, clearing a rule closes everything, and stale requests are denied", async () => {
  const { c, front, ask, rule } = fixture()
  rule(front, "auto", { seconds: 300, hours: 8 })
  const auto = ask(front, "auto-1")
  await c.idle()
  assert.equal(c.status(auto.id).state, "active")
  rule(front, "ask", { seconds: 300 })
  await c.idle()
  assert.equal(c.status(auto.id).reason, "policy_changed")

  const approved = ask(front, "ask-1")
  c.decide(approved.id, { decision: "approve", revision: approved.revision })
  const pending = ask(front, "ask-2")
  await c.idle()
  // Shortening the limit below what a request asked for denies it.
  const long = ask(front, "ask-3", { seconds: 200 })
  rule(front, "ask", { seconds: 100 })
  assert.equal(c.status(long.id).reason, "policy_changed")
  assert.equal(c.status(approved.id).state, "active")
  assert.throws(() => c.decide(long.id, { decision: "approve", revision: long.revision }), rejected(409))
  rule(front, "never")
  await c.idle()
  assert.equal(c.status(approved.id).reason, "policy_changed")
  assert.equal(c.status(pending.id).state, "denied")
  assert.equal(c.status(pending.id).reason, "policy_changed")
  assert.throws(() => ask(front, "after"), rejected(403))
})

test("execution and restart check the rules again", async () => {
  const { c, runtime, store, agents, front, ask, rule, client, now } = fixture()
  rule(front, "auto", { seconds: 300, hours: 1 })
  const g = ask(front, "call-1")
  const other = ask(front, "call-2")
  await c.idle()
  assert.deepEqual(await c.execute(g.id, client(front), { code: "print(1)" }), { exit: 0, output: "ok", truncated: false })
  // A rule removed while the controller is down, or before a run, closes the grant then.
  store.db.prepare("DELETE FROM rules").run()
  await assert.rejects(c.execute(g.id, client(front), { code: "print(1)" }), rejected(409))
  assert.equal(c.status(g.id).reason, "policy_changed")
  const restarted = new Controller(store, runtime, now, true)
  await restarted.recover()
  assert.equal(restarted.status(other.id).state, "closed")
  assert.ok(agents)
})

test("one agent holds two grants in one session, retries are idempotent, and it can reacquire after release", async () => {
  const { c, front, ask, rule } = fixture()
  rule(front, "auto", { seconds: 300, hours: 1 })
  rule(front, "auto", { seconds: 300, hours: 1 }, "status")
  const a = ask(front, "call-1")
  const b = ask(front, "call-2", { operation: "status" })
  assert.equal(ask(front, "call-1").id, a.id)
  // A retry of the same call with different terms is refused, not merged.
  assert.throws(() => ask(front, "call-1", { seconds: 30 }), rejected(409))
  await c.idle()
  assert.deepEqual([c.status(a.id).state, c.status(b.id).state], ["active", "active"])
  c.close(a.id, "released")
  await c.idle()
  const again = ask(front, "call-3")
  assert.notEqual(again.id, a.id)
  await c.idle()
  assert.equal(c.status(again.id).state, "active")
  assert.equal(c.status(b.id).state, "active")
})

test("a session ending releases its own grants and pending requests, and no other session's", async () => {
  const { c, front, ask, rule, client } = fixture()
  rule(front, "auto", { seconds: 300, hours: 1 })
  rule(front, "ask", { seconds: 300 }, "status")
  const A = "a".repeat(64), B = "b".repeat(64)
  const a = ask(front, "call-1", {}, A)
  const aPending = ask(front, "call-2", { operation: "status" }, A)
  const b = ask(front, "call-1", {}, B)
  assert.notEqual(a.id, b.id)
  await c.idle()
  // Another session of the same agent cannot see or use the grant.
  assert.throws(() => c.assigned(a.id, client(front, B)), rejected(404))
  c.endSession(client(front, A))
  await c.idle()
  assert.equal(c.status(a.id).reason, "released")
  assert.equal(c.status(aPending.id).reason, "session_ended")
  assert.equal(c.status(b.id).state, "active")
})

test("removing an agent, re-enrolling it or unpairing its gateway takes access away for good", async () => {
  const { c, agents, gateway, token, front, patrol, ask, rule } = fixture()
  // These checks are about rules; first-time asks have their own test.
  agents.setFirstAsk({ on: false })
  rule(front, "auto", { seconds: 300, hours: 1 })
  rule(patrol, "auto", { seconds: 300, hours: 1 })
  const g = ask(front, "call-1")
  await c.idle()
  // The runtime no longer has "front": its grant closes and its rules go.
  agents.sync(gateway, { agents: ["patrol"] })
  await c.idle()
  assert.equal(c.status(g.id).reason, "policy_changed")
  assert.equal(agents.rules().filter(r => r.agent === front.id).length, 0)
  // "front" returns under the same name: a new enrollment with no access.
  const [back] = agents.sync(gateway, { agents: ["patrol", "front"] }).filter(a => a.name === "front")
  assert.notEqual(back.enrollment, front.id)
  assert.throws(() => ask(agents.agent(back.enrollment)!, "call-2"), rejected(403))
  // The same name behind another gateway is another agent.
  const other = agents.gateway(agents.pair({ code: agents.pairing().code, name: "laptop" }).token)!
  const [twin] = agents.sync(other, { agents: ["patrol"] })
  assert.throws(() => ask(agents.agent(twin.enrollment)!, "call-3"), rejected(403))

  const p = ask(patrol, "call-4")
  await c.idle()
  agents.revoke(gateway.id)
  await c.idle()
  assert.equal(c.status(p.id).reason, "policy_changed")
  assert.equal(agents.gateway(token), undefined)
  assert.throws(() => agents.revoke(gateway.id), rejected(404))
  assert.ok(agents.gateway(agents.pair({ code: agents.pairing().code, name: "third" }).token))
  assert.deepEqual(agents.history().map(e => e.action).filter(a => a === "gateway_revoked"), ["gateway_revoked"])
  // Old entries keep naming who they were about after the agent and gateway are gone.
  const history = agents.history()
  assert.equal(history.find(e => e.action === "gateway_revoked")!.gatewayName, gateway.name)
  assert.ok(history.some(e => e.action === "agent_removed" && e.agentName === "front" && e.detail?.name === "front"))
  assert.throws(() => c.store.db.exec("DELETE FROM audit"), /append only/)
  assert.throws(() => c.store.db.exec("UPDATE audit SET actor = 'x'"), /append only/)
})

test("an undecided cell is asked for the first time, and the owner's answer becomes the rule", async () => {
  const { c, agents, front, patrol, ask, rule } = fixture()
  assert.equal(agents.firstAsk(), true, "on by default")
  const g = ask(front, "call-1")
  assert.equal(g.state, "requested")
  assert.equal(g.policy!.mode, "first")
  // One first-time request per cell waits at a time.
  assert.throws(() => ask(front, "call-2"), rejected(429))
  // What is kept has to fit the answer.
  for (const remember of ["never", "auto", "yes"])
    assert.throws(() => c.decide(g.id, { revision: g.revision, decision: "approve", remember }), rejected(400))
  c.decide(g.id, { revision: g.revision, decision: "approve", seconds: 60, remember: "ask" })
  await c.idle()
  assert.equal(c.status(g.id).state, "active")
  // Approving keeps Ask, long enough for what was asked: the next request is an ordinary one.
  const kept = agents.rule(front.id, CAMERA, "front")!
  assert.equal(kept.mode, "ask")
  assert.ok(kept.seconds >= 60)
  assert.ok(agents.history().some(e => e.action === "rule_set" && (e.detail as { via?: string }).via === "first_request"))
  const next = ask(front, "call-3")
  assert.equal(next.policy!.mode, "ask")
  // An ordinary request cannot change a rule from its card.
  assert.throws(() => c.decide(next.id, { revision: next.revision, decision: "deny", remember: "never" }), rejected(400))

  // Denied with "never": the cell is set to Never, hidden from the agent and refused.
  const p = ask(patrol, "call-4")
  c.decide(p.id, { revision: p.revision, decision: "deny", remember: "never" })
  assert.equal(agents.rule(patrol.id, CAMERA, "front")!.mode, "never")
  assert.throws(() => ask(patrol, "call-5"), rejected(403))
  // The owner can put a cell back to undecided.
  rule(patrol, "undecided")
  assert.equal(agents.rule(patrol.id, CAMERA, "front"), undefined)
  assert.equal(ask(patrol, "call-6").policy!.mode, "first")

  // Approved once and still undecided: a first-time grant stands until first-time asks are turned off.
  const once = ask(front, "call-7", { operation: "status" })
  c.decide(once.id, { revision: once.revision, decision: "approve", seconds: 60 })
  await c.idle()
  assert.equal(c.status(once.id).state, "active")
  assert.equal(agents.rule(front.id, CAMERA, "status"), undefined)
  agents.setFirstAsk({ on: false })
  await c.idle()
  assert.equal(c.status(once.id).reason, "policy_changed")
  assert.throws(() => ask(front, "call-8", { operation: "status" }), rejected(403))
  assert.equal(ask(front, "call-9").policy!.mode, "ask", "decided cells are unaffected")
  for (const bad of [{}, { on: "no" }, { on: true, extra: 1 }]) assert.throws(() => agents.setFirstAsk(bad), rejected(400))
})

test("the owner is alerted when a request waits for them, never for an automatic one", () => {
  const { c, front, patrol, ask, rule } = fixture()
  const alerted: string[] = []
  c.requested = g => { alerted.push(g.policy!.mode) }
  ask(front, "call-1")
  rule(patrol, "ask", { seconds: 60 })
  ask(patrol, "call-2")
  rule(patrol, "auto", { seconds: 60, hours: 1 }, "status")
  assert.equal(ask(patrol, "call-3", { operation: "status" }).state, "approved")
  assert.deepEqual(alerted, ["first", "ask"])
  // An alert that fails never blocks the request.
  c.requested = () => { throw new Error("push service down") }
  assert.equal(ask(front, "call-4", { operation: "status" }).state, "requested")
})
