// Standalone preview only. Never served by Pirlo's HTTP process.
let sample
function resetSample() {
  const now = Date.now()
  const grants = [], activity = []
  for (const [i, operation, state] of [[1,"status","closed"],[2,"status","active"],[3,"front","requested"],[4,"status","requested"]]) {
    const id = "00000000-0000-4000-8000-" + String(i).padStart(12,"0")
    const g = {
      id, state, scope: sampleScopes[operation], client: "openclaw/" + operation + "/sample" + i,
      asserted: { agent: operation, task: "sample-" + i, purpose: operation === "front" ? "Check the front door for a delivery." : "Check whether the cameras are online." },
      decisionDue: now + 120000, deadline: state === "active" ? now + 240000 : undefined,
      requestedSeconds: operation === "front" ? 120 : 90, revision: "sample-revision-" + i, sandbox: "pirlo-sample-" + i,
    }
    if (state === "closed") g.reason = "released"
    grants.push(g)
    const index = ["requested","approved","provisioning","active","closing","closed"].indexOf(state)
    for (let j = 0; j <= index; j++) {
      activity.push({ at: now - 60000 * (4 - i) + (j-index)*1800, grant_id: id, actor: ["client","owner","controller","controller","client","controller"][j],
        state:["requested","approved","provisioning","active","closing","closed"][j] })
    }
  }
  sample = { grants, activity, roles: Object.keys(sampleScopes), operations: sampleCatalog, service: sampleService }
}
resetSample()

function change(g, state, actor, reason) {
  g.state = state
  if (reason) g.reason = reason
  sample.activity.push({ at: Date.now(), grant_id:g.id, state, actor, reason })
}
function finish(g, reason) {
  change(g,"closing",reason === "expired" ? "controller" : "owner",reason)
  setTimeout(() => {
    if (sample.grants.includes(g)) change(g,"closed","controller",reason)
    sync()
  },1400)
}
async function sampleApi(path, payload) {
  const now = Date.now()
  for (const g of sample.grants) {
    if (g.state === "requested" && g.decisionDue <= now) change(g,"timed_out","controller")
    if (g.state === "active" && g.deadline <= now) finish(g,"expired")
  }
  if (path === "console") return JSON.parse(JSON.stringify({ ...sample, now }))
  const grant = sample.grants.find(g => g.id === path.split("/")[1])
  if (path.endsWith("/revoke") && grant.state === "active") return finish(grant,"revoked")
  if (grant.state !== "requested" || payload.revision !== grant.revision) throw new Error("409")
  if (payload.decision === "deny") change(grant,"denied","owner")
  else {
    grant.deadline = now + payload.seconds*1000
    change(grant,"approved","owner")
    change(grant,"active","controller")
  }
}
