"use strict"

const $ = selector => document.querySelector(selector)
const main = $("#main")
const modal = $("dialog")
const preview = typeof sampleApi === "function"
const paths = {
  back: '<path d="M19 12H5m7-7-7 7 7 7"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/>',
  vault: '<path d="M20 22a12 12 0 1 1 6 6L11 43H5v-7l5-5h5v-5h1z"/><circle cx="33" cy="14" r="3.4"/><path d="m22 25-12 12"/>',
  agents: '<circle cx="19" cy="15" r="7.5"/><path d="M5 40v-3c0-6.2 6.3-10 14-10s14 3.8 14 10v3H5Zm26-31a7 7 0 0 1 0 13.5m5 5c5 1.5 7 5 7 9V40h-5"/>',
  active: '<path d="M10 5h28M10 43h28M14 5v6c0 7 6 9 9 13-3 4-9 6-9 13v6m20-38v6c0 7-6 9-9 13 3 4 9 6 9 13v6"/><path d="M18.5 15h11L24 20.5zM18 39l6-5 6 5z" fill="currentColor" stroke-width=".8"/><path d="M24 28v2"/>',
  activity: '<path d="M13 35V11a5 5 0 0 1 5-5h20a5 5 0 0 1 5 5v3h-9m0 23V11a5 5 0 0 1 4-5M20 16h8m-8 6h8m-8 6h5M5 35h19v2a5 5 0 0 0 10 0m-5 5H10a5 5 0 0 1-5-5v-2"/>',
  approvals: '<rect x="5" y="10" width="38" height="28" rx="3"/><path d="m6 12 18 14 18-14M6 36l13-13m23 13L29 23"/>',
}
const titles = { approvals: "Approvals", vault: "Vault", agents: "Agents", active: "Active access", activity: "Activity" }
const labels = {
  requested: "Requested", approved: "Approved", provisioning: "Setting up", active: "Active", closing: "Closing",
  closed: "Closed", cleanup_unconfirmed: "Cleanup unconfirmed", timed_out: "Timed out", denied: "Denied", executed: "Executed",
}
const pending = ["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"]
const icon = name => `<svg class="${name}" aria-hidden="true" viewBox="0 0 ${name in titles ? "48 48" : "24 24"}">${paths[name]}</svg>`
const escapeText = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c])
const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many)
const roleName = name => name === "front" ? "Front Door Checker" : name === "status" ? "Camera Status" : name
const operationName = op => op === "front" ? "Front door snapshot" : "Camera inventory"
const time = ms => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })
const stamp = ms => new Date(ms).toLocaleDateString([], {month:"short",day:"numeric"}) + " · " + time(ms)
const route = () => location.hash.slice(1).split("/")
const pill = state => `<span class="pill ${state}">${labels[state]}</span>`
let key = "", data, offset = 0, generation = 0, lastSuccess = 0, filter = "All", busy = false, toast
$("#lock").innerHTML = icon("lock")
$("#back").innerHTML = icon("back")

function message(text) {
  clearTimeout(toast)
  $("#notice").textContent = text
  $("#notice").hidden = false
  toast = setTimeout(() => { $("#notice").hidden = true }, 4400)
}

async function api(path, payload) {
  if (preview) return sampleApi(path, payload)
  const response = await fetch("/v1/" + path, {
    method: payload ? "POST" : "GET", cache: "no-store", redirect: "error",
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

function lock(error = "") {
  generation++
  key = ""
  data = undefined
  lastSuccess = 0
  busy = false
  modal.close()
  modal.innerHTML = ""
  $("#lock").hidden = $("#back").hidden = $("#footer").hidden = $("#notice").hidden = true
  document.title = "Unlock · Pirlo"
  main.innerHTML = `<form class="panel signin">
    <span class="glyph">${icon("vault")}</span>
    <h1>Unlock Pirlo</h1>
    <p>Use the owner token for this lab. It stays in memory until you lock the console or reload.</p>
    <label for="token">Owner token</label>
    <input id="token" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" required>
    <button class="primary">Unlock console ${icon("arrow")}</button>
    <p class="warn" role="alert">${escapeText(error)}</p></form>`
}

function status() {
  const footer = $("#footer")
  footer.hidden = false
  const stale = Date.now() - lastSuccess > 12000
  footer.className = preview ? "demo" : stale ? "offline" : ""
  const content = preview
    ? 'Sample data <i></i><button data-action="reset">Reset demo</button>'
    : stale ? 'Connection lost <i></i><button data-action="retry">Retry</button>'
    : 'Controller online <i></i> Lab environment'
  if (footer.innerHTML !== content) footer.innerHTML = content
}

function tick() {
  if (!data) return
  status()
  for (const el of document.querySelectorAll("[data-until]")) {
    const seconds = Math.max(0, Math.ceil((Number(el.dataset.until) - Date.now() - offset) / 1000))
    el.textContent = seconds ? Math.floor(seconds/60) + ":" + String(seconds%60).padStart(2, "0") : "Due now"
  }
}

async function sync(force = false) {
  if (!key || busy) return
  const current = ++generation
  try {
    const { now, ...fresh } = await api("console")
    if (current !== generation) return
    offset = now - Date.now()
    lastSuccess = Date.now()
    const changed = JSON.stringify(data) !== JSON.stringify(fresh)
    data = fresh
    if (changed || force) render()
    tick()
  } catch (error) {
    if (current !== generation) return
    if (["401", "403"].includes(error.message)) return lock("A valid owner token is required.")
    if (!data) return lock("Unable to reach Pirlo. Try again.")
    lastSuccess = 0
    status()
    if (force) message("Unable to refresh. Showing the last known state.")
  }
}

function dashboard(requests, live, agents) {
  const active = live.filter(g => g.state === "active").length
  const latest = data.activity.at(-1)
  const waiting = live.some(g => g.state === "cleanup_unconfirmed")
  const summary = {
    vault: "1 vault item",
    agents: count(agents.length, "agent"),
    active: waiting ? "Check cleanup" : live.length !== active ? count(live.length, "grant") : count(active, "active grant"),
    activity: latest ? count(data.activity.length, "event") : "No events yet",
  }
  return `<div class="home">
    <a class="tile hero" href="#approvals">
      <h2>Approvals</h2><p>${requests.length ? count(requests.length, "pending request") : "No pending requests"}</p>
      <span class="action">${requests.length ? "Review" : "View inbox"} ${icon("arrow")}</span>
    </a>
    ${Object.entries(summary).map(([name, value]) => `<a class="tile" href="#${name}">
      ${icon("chevron")}<span class="glyph">${icon(name)}</span>
      <h2>${titles[name]}</h2><p>${value}</p>
    </a>`).join("")}
  </div>`
}

function empty(view, title, details) {
  return `<div class="panel empty"><span class="glyph">${icon(view)}</span><h2>${title}</h2><p>${details}</p></div>`
}

function scopeInfo(g) {
  const endpoint = g.scope.policy.network_policies.camera.endpoints[0]
  return `<details><summary>Request details</summary><dl>
    <dt>Identity</dt><dd>${g.client.startsWith("openclaw/") ? "OpenClaw" : "Lab client"}</dd>
    <dt>Agent</dt><dd>${escapeText(g.asserted.agent)} · client-reported</dd>
    <dt>Task</dt><dd>${escapeText(g.asserted.task)}</dd>
    <dt>Sandbox</dt><dd>${escapeText(g.sandbox)}</dd>
    <dt>Destination</dt><dd>${escapeText(endpoint.host)}:${endpoint.port}</dd>
    <dt>Routes</dt><dd>${endpoint.rules.map(r => `<code>${escapeText(r.allow.method)} ${escapeText(r.allow.path)}</code>`).join("<br>")}</dd>
    <dt>Grant</dt><dd>${g.id}</dd><dt>Revision</dt><dd>${g.revision}</dd>
    </dl></details>`
}

function grantCard(g) {
  const requested = g.state === "requested"
  const running = ["approved", "provisioning", "active"].includes(g.state)
  const warning = g.state === "cleanup_unconfirmed" ? "Pirlo could not verify removal. Access may still work. Cleanup will retry."
    : g.state === "closing" ? "Waiting for OpenShell to confirm removal." : ""
  return `<article id="grant-${g.id}" class="panel">
    <div class="meta">${pill(g.state)}
    ${requested || running ? `<span>${requested ? "Decide in" : "Scheduled close in"} <strong data-until="${requested ? g.decisionDue : g.deadline}"></strong></span>` : ""}</div>
    <h2>${escapeText(roleName(g.asserted.agent))}</h2>
    <p><strong>Home Protect</strong> · ${operationName(g.scope.operation)}</p>
    <p>${escapeText(g.scope.description)}</p>
    <p>Stated purpose · ${escapeText(g.asserted.purpose)}</p>
    <p>${g.client.startsWith("openclaw/") ? (g.scope.operation === "front" ? "OpenClaw receives a snapshot confirmation only." : "OpenClaw receives a connectivity result only.") : escapeText(g.scope.output)}</p>
    <p class="meta">Request #${g.id.slice(-6)} · ${g.client.startsWith("openclaw/") ? "OpenClaw" : "Lab client"}</p>
    ${scopeInfo(g)}
    ${requested ? `<label for="duration-${g.id}">Duration in seconds · requested ${g.requestedSeconds}</label>
      <input id="duration-${g.id}" type="number" inputmode="numeric" min="1" max="${g.requestedSeconds}" value="${g.requestedSeconds}" required>
      <p class="note">Time starts at approval. Access may continue during a controller outage.</p>
      <div class="actions"><button class="secondary" data-action="deny" data-id="${g.id}">Deny</button>
      <button class="primary" data-action="approve" data-id="${g.id}">Approve</button></div>` : ""}
    ${running ? `<p class="note">Scheduled to close at ${time(g.deadline)}. Cleanup can take longer.</p>
      <div class="actions"><button class="danger" data-action="revoke" data-id="${g.id}">Revoke access</button></div>` : ""}
    ${warning ? `<p class="warn">${warning}</p>` : ""}
    ${!requested && !running && !warning ? `<p class="note">${labels[g.state]}${g.reason ? " · " + escapeText(g.reason.replaceAll("_", " ")) : ""}</p>` : ""}
  </article>`
}

function vault() {
  return `<article class="panel"><span class="eyebrow">OpenShell provider</span>
    <h2>Home Protect</h2><p>Simulated UniFi Protect · Managed by OpenShell</p>
    <p>The key stays with OpenShell. Each operation requires a separate owner decision.</p></article>
    ${Object.entries(data.operations).map(([op, item]) => `<article class="panel">
    <h3>${operationName(op)}</h3><p>${escapeText(item.description)}</p>
    <details><summary>Allowed routes</summary>${item.routes.map(r => `<p><code>${escapeText(r.method)} ${escapeText(r.path)}</code></p>`).join("")}</details>
    </article>`).join("")}`
}

function agentList(agents) {
  return agents.map(({name, origin, grants}) => `<article class="panel">
    <div class="eyebrow">${origin}</div><h2>${escapeText(roleName(name))}</h2>
    <p>${count(grants.length, "request")} · ${count(grants.filter(g => g.state === "active").length, "active grant")}</p>
    ${grants.length ? `<details><summary>Session history</summary>${grants.slice().reverse().map(g => grantLink(g)).join("")}</details>` : ""}
  </article>`).join("") || empty("agents", "No agents yet", "Configured OpenClaw roles and requesting lab agents will appear here.")
}

function grantLink(g) {
  return `<a class="line" href="#grant/${g.id}"><span><strong>${operationName(g.scope.operation)}</strong>
    <small>${g.sandbox}</small></span>${pill(g.state)}</a>`
}

function activity() {
  const groups = { All: [], Decisions: ["approved","denied","timed_out"], Access: ["active","executed","closing","closed","cleanup_unconfirmed"] }
  const rows = data.activity.filter(e => filter === "All" || groups[filter].includes(e.state)).reverse()
  const byId = new Map(data.grants.map(g => [g.id,g]))
  return `<div><div class="filters">${Object.keys(groups).map(name =>
    `<button data-filter="${name}" aria-pressed="${filter === name}">${name}</button>`).join("")}</div>
    <div class="panel">${rows.map(e => {
      const g = byId.get(e.grant_id)
      return `<a class="line" href="#grant/${g.id}"><span><strong>${labels[e.state]} · ${escapeText(roleName(g.asserted.agent))}</strong>
        <small>${stamp(e.at)} · ${escapeText(e.actor)}${e.reason ? " · " + escapeText(e.reason.replaceAll("_", " ")) : ""}</small>
      </span>${icon("chevron")}</a>`
    }).join("") || "<p>No matching events yet.</p>"}</div></div>`
}

function render() {
  const [view, id] = route()
  const { grants } = data
  const requests = grants.filter(g => g.state === "requested")
  const live = grants.filter(g => pending.includes(g.state))
  const agents = data.roles.map(name => ({ name, origin: "OpenClaw", grants: [] }))
  for (const grant of grants) {
    const name = grant.asserted.agent
    const origin = grant.client.startsWith("openclaw/") ? "OpenClaw" : "Lab · reported"
    let agent = agents.find(a => a.name === name && a.origin === origin)
    if (!agent) {
      agent = { name, origin, grants: [] }
      agents.push(agent)
    }
    agent.grants.push(grant)
  }
  const single = grants.find(g => g.id === id)
  const title = view === "grant" ? "Grant details" : Object.hasOwn(titles, view) ? titles[view] : ""
  const iconName = view === "grant" ? "activity" : view
  const views = {
    grant: () => single ? grantCard(single) : empty("activity", "Grant unavailable", "Check the request link."),
    approvals: () => requests.map(grantCard).join("") || empty("approvals", "All caught up", "New access requests will appear here."),
    active: () => live.map(grantCard).join("") || empty("active", "No open grants", "Approved access will appear here until cleanup is confirmed."),
    agents: () => agentList(agents),
    vault, activity,
  }
  const previous = document.activeElement?.id
  const drafts = [...main.querySelectorAll("input[type=number]")].map(el => [el.id, el.value])
  const expanded = [...main.querySelectorAll("article[id] details[open]")].map(el => el.closest("article").id)
  $("#back").hidden = !title
  $("#lock").hidden = preview
  document.title = (title || "Owner console") + " · Pirlo"
  main.innerHTML = title
    ? `<div class="title">${icon(iconName)}<h1>${title}</h1></div><div class="stack">${views[view]()}</div>`
    : dashboard(requests, live, agents)
  for (const [name, value] of drafts) {
    const input = document.getElementById(name)
    if (input) input.value = value
  }
  for (const name of expanded) {
    const details = document.getElementById(name)?.querySelector("details")
    if (details) details.open = true
  }
  if (previous) document.getElementById(previous)?.focus({ preventScroll: true })
  tick()
}

function confirmAction(action, id) {
  const g = data.grants.find(g => g.id === id)
  const duration = document.getElementById("duration-" + id)
  if (action === "approve" && !duration.reportValidity()) return
  const seconds = duration?.valueAsNumber
  const label = { approve: "Approve", deny: "Deny", revoke: "Revoke" }[action]
  modal.innerHTML = `<h2 id="dialog-title">${label} access?</h2>
    <p>${escapeText(roleName(g.asserted.agent))} · ${operationName(g.scope.operation)} · #${g.id.slice(-6)}</p>
    <p>${action === "approve" ? "Allow for " + count(seconds,"second") + " from approval."
      : action === "deny" ? "This request will end without granting access." : "Pirlo will start cleanup immediately. Access may persist until removal is confirmed."}</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="${action === "approve" ? "primary" : "danger"}" id="confirm">${label}</button></div>`
  $("#confirm").onclick = async () => {
    if (busy) return
    busy = true
    const current = ++generation
    modal.close()
    try {
      const revoke = action === "revoke"
      const payload = revoke ? {} : { revision: g.revision, decision: action }
      if (action === "approve") payload.seconds = seconds
      await api("grants/" + id + (revoke ? "/revoke" : "/decision"), payload)
      if (current === generation) message(revoke ? "Cleanup requested" : action === "approve" ? "Approved · setting up access" : "Request denied")
    } catch (error) {
      if (current === generation) message(error.message === "409" ? "Request changed or expired. Check its current state." : "Could not confirm the change. Check its current state.")
    } finally {
      if (current === generation) {
        busy = false
        await sync(true)
      }
    }
  }
  modal.showModal()
}

document.addEventListener("submit", event => {
  event.preventDefault()
  key = $("#token").value.trim()
  $("#token").value = ""
  if (key) sync(true)
})
$("#lock").onclick = () => lock()
document.addEventListener("click", event => {
  const btn = event.target.closest("button")
  if (!btn || !data || busy) return
  if (btn.dataset.filter) {
    filter = btn.dataset.filter
    render()
  }
  const action = btn.dataset.action
  if (action === "retry") sync(true)
  if (action === "cancel") modal.close()
  if (action === "reset" && preview) {
    resetSample()
    location.hash = "home"
    sync(true)
    message("Sample data restored")
  }
  if (["approve","deny","revoke"].includes(action)) confirmAction(action, btn.dataset.id)
})
window.addEventListener("hashchange", () => {
  modal.close()
  if (data) render()
  window.scrollTo(0,0)
  main.focus({preventScroll:true})
})
window.addEventListener("pagehide", () => { if (!preview) lock() })
if (preview) {
  key = "preview"
  sync(true)
} else lock()
setInterval(tick,1000)
setInterval(() => { if (!document.hidden && !busy && data) sync() },5000)
document.addEventListener("visibilitychange", () => { if (!document.hidden && data) sync(true) })
