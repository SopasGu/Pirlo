import test from "node:test"
import assert from "node:assert/strict"
import { reviewLinks } from "../../openclaw/index.js"

const parent = { requesterSessionKey: "agent:main:main" }
const ctx = { agentId: "front", sessionKey: "agent:front:subagent:example" }
const grant = { id: "00000000-0000-4000-8000-000000000003", state: "requested" }
const event = { childSessionKey: ctx.sessionKey }

function fixture(failFirst = false) {
  const hooks = {}, calls = [], warnings = []
  const notify = reviewLinks({
    on: (name, fn) => { hooks[name] = fn },
    logger: { warn: text => warnings.push(text) },
  }, async (binary, args) => {
    calls.push({ binary, args })
    if (calls.length === 1 && failFirst) throw new Error("private CLI error")
  })
  return { hooks, calls, warnings, notify }
}

test("only pending requests from the mapped parent post links, once per grant", async () => {
  const { hooks, calls, notify } = fixture()
  await notify(ctx, grant)
  hooks.subagent_spawned(event, { requesterSessionKey: "agent:other:main" })
  await notify(ctx, grant)
  hooks.subagent_spawned(event, parent)
  await notify(ctx, { ...grant, state: "closed" })
  await assert.rejects(notify(ctx, { ...grant, id: "bad#fragment" }))
  assert.equal(calls.length, 0)
  await Promise.all([notify(ctx, grant), notify(ctx, grant)])
  hooks.subagent_spawned(event, parent)
  await notify(ctx, grant)
  hooks.subagent_ended({ targetSessionKey: ctx.sessionKey })
  await notify(ctx, { ...grant, id: grant.id.replace(/3$/, "4") })
  assert.equal(calls.length, 1)
  const { binary, args } = calls[0]
  assert.equal(binary, "openclaw")
  assert.deepEqual(args.slice(0, 4), ["gateway", "call", "chat.inject", "--params"])
  assert.deepEqual(JSON.parse(args[4]), {
    sessionKey: parent.requesterSessionKey,
    message: "Front Door Checker requested access for 2 min. [Review #000003 in Pirlo](http://127.0.0.1:18767/console/#grant/" + grant.id + ")",
  })
})

test("a failed notification exposes no CLI output and can be retried", async () => {
  const { hooks, calls, warnings, notify } = fixture(true)
  hooks.subagent_spawned(event, parent)
  await notify(ctx, grant)
  assert.match(warnings.at(-1), /Check the Approvals view/)
  assert.ok(!warnings.join("").includes("private CLI error"))
  await notify(ctx, grant)
  await notify(ctx, grant)
  assert.equal(calls.length, 2)
})
