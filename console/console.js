"use strict"

const $ = selector => document.querySelector(selector)
const main = $("#main")
const modal = $("dialog")
const preview = typeof sampleApi === "function"
const serve = document.documentElement.dataset.owner === "serve"
const paths = {
  back: '<path d="M19 12H5m7-7-7 7 7 7"/>',
  arrow: '<path d="M4 12h16m-6-6 6 6-6 6"/>',
  chevron: '<path d="m9 5 7 7-7 7"/>',
  lock: '<rect x="5" y="10" width="14" height="11" rx="2"/><path d="M8 10V7a4 4 0 1 1 8 0v3m-4 5v2"/>',
  vault: '<path d="m13.5 12.5-3 3H8v3H5v2H2v-4l8-8a6 6 0 1 1 3.5 4Z"/><circle cx="16.5" cy="7" r="1"/>',
  agents: '<circle cx="9" cy="8" r="4"/><path d="M2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1M16 4a4 4 0 0 1 0 8m2 2a5 5 0 0 1 4 5v1"/>',
  active: '<path d="M12 3 4 6v6c0 4 4 7 8 9 4-2 8-5 8-9V6zM8.5 12l2.4 2.4 4.7-5"/>',
  activity: '<path d="M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v5l3 2"/>',
  approvals: '<path d="M3 13l3-9h12l3 9v6H3zm0 0h5l2 3h4l2-3h5"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  write: '<path d="M4 20h4L19 9l-4-4L4 16zm10-14 4 4"/>',
  status: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
}
const titles = { approvals: "Approvals", vault: "Vault", agents: "Agents", active: "Active access", activity: "Activity",
  catalog: "More services" }
const labels = {
  requested: "Requested", approved: "Approved", provisioning: "Setting up", active: "Active", closing: "Closing",
  closed: "Closed", cleanup_unconfirmed: "Cleanup unconfirmed", timed_out: "Timed out", denied: "Denied", executed: "Executed",
}
const pending = ["approved", "provisioning", "active", "closing", "cleanup_unconfirmed"]
const icon = name => `<svg class="${name}" aria-hidden="true" viewBox="0 0 24 24">${paths[name]}</svg>`
const escapeText = value => String(value).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"})[c])
const count = (n, one, many = one + "s") => n + " " + (n === 1 ? one : many)
const roleName = name => name === "front" ? "Front Door Checker" : name === "status" ? "Camera Status" : name
const time = ms => new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit", second: "2-digit" })
const stamp = ms => new Date(ms).toLocaleDateString([], {month:"short",day:"numeric"}) + " · " + time(ms)
const route = () => (location.hash.slice(1) || (preview ? "approvals" : "home")).split("/")
const pill = state => `<span class="pill ${state}">${labels[state]}</span>`
let key = "", data, offset = 0, generation = 0, lastSuccess = 0, filter = "All", busy = false, toast
// Adding a key, one step at a time. Held in memory only, and cleared on lock.
let wiz
// An OpenAPI import in progress: the uploaded text, Pirlo's preview, the owner's choices and the review.
// Held in memory only, and cleared on lock.
let importState
$("#lock").innerHTML = icon("lock")
$("#back").innerHTML = icon("back")

function quiet() {
  clearTimeout(toast)
  $("#notice").hidden = true
}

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
    headers: { ...(serve ? { "X-Pirlo-Console": "1" } : { Authorization: "Bearer " + key }),
      "Content-Type": "application/json" },
    body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) {
    // Pirlo may say what to correct, in fixed words that never repeat what was entered.
    const { reason } = await response.json().catch(() => ({}))
    throw Object.assign(new Error(String(response.status)), typeof reason === "string" ? { reason } : {})
  }
  return response.json()
}

function lock(error = "") {
  generation++
  key = ""
  data = undefined
  lastSuccess = 0
  busy = false
  importState = undefined
  wiz = undefined
  modal.close()
  modal.innerHTML = ""
  $("#lock").hidden = $("#back").hidden = $("#footer").hidden = $("#notice").hidden = true
  if (serve) {
    document.title = "Pirlo"
    main.innerHTML = `<form class="panel signin"><h1>${error ? "Access unavailable" : "Console hidden"}</h1>
      ${error ? `<p>${escapeText(error)}</p>` : ""}
      <button class="primary">${error ? "Try again" : "Show console"}</button></form>`
    return
  }
  document.title = "Unlock · Pirlo"
  main.innerHTML = `<form class="panel signin">
    <span class="glyph">${icon("vault")}</span>
    <h1>Unlock Pirlo</h1>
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
    : 'Online'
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

let build
async function sync(force = false, afterDecision = false) {
  if (!key || (busy && !afterDecision)) return
  const current = ++generation
  try {
    const { now, ...fresh } = await api("console")
    if (current !== generation) return
    // The controller was updated since this page loaded: reload, unless the owner is in the middle of something.
    if (build && fresh.build !== build && !modal.open && !wiz && !busy && !importState) return location.reload()
    build ??= fresh.build
    offset = now - Date.now()
    lastSuccess = Date.now()
    const changed = JSON.stringify(data) !== JSON.stringify(fresh)
    data = fresh
    // Do not wipe a vault form the owner is filling in. A forced refresh after submitting still renders.
    const editing = [...document.querySelectorAll("#wizard input")].some(i => i.value)
      || (route()[0] === "catalog" && !!importState)
    if (wiz) advance()
    if (force || (changed && !editing)) render()
    tick()
  } catch (error) {
    if (current !== generation) return
    if (["401", "403"].includes(error.message)) return lock(serve ? "Your device needs the configured owner identity." : "A valid owner token is required.")
    if (!data) return lock("Unable to reach Pirlo. Try again.")
    lastSuccess = 0
    status()
    if (force) message("Unable to refresh. Showing the last known state.")
  } finally {
    if (afterDecision && current === generation) busy = false
  }
}

function dashboard(requests, live, agents) {
  const active = live.filter(g => g.state === "active").length
  const latest = data.activity.at(-1)
  const waiting = live.some(g => g.state === "cleanup_unconfirmed")
  const summary = {
    vault: data.vault ? (data.vault.items.some(i => i.mismatch) ? "Check vault" : count(data.vault.items.length, "vault item")) : "1 vault item",
    agents: data.agents ? count(data.agents.agents.length, "paired agent") : count(agents.length, "agent"),
    active: waiting ? "Check cleanup" : live.length !== active ? count(live.length, "grant") : count(active, "active grant"),
    activity: latest ? count(data.activity.length, "event") : "No events yet",
  }
  return `<div class="home">
    <a class="tile hero" href="#approvals">
      <span class="glyph">${icon("approvals")}</span>
      <div><h2>Approvals</h2><p>${requests.length ? count(requests.length, "pending request") : "No pending requests"}</p></div>
      ${icon("arrow")}
    </a>
    ${Object.entries(summary).map(([name, value]) => `<a class="tile" href="#${name}">
      ${icon("chevron")}<span class="glyph">${icon(name)}</span>
      <h2>${titles[name]}</h2><p>${value}</p>
    </a>`).join("")}
  </div>`
}

function empty(view, title, details) {
  return `<div class="panel empty"><span class="glyph">${icon(view)}</span><h2>${title}</h2>${details ? `<p>${details}</p>` : ""}</div>`
}

function duration(seconds) {
  const minutes = Math.floor(seconds / 60)
  const rest = seconds % 60
  return [minutes && minutes + " min", rest && rest + " sec"].filter(Boolean).join(" ")
}

function requester(g) {
  if (g.client.startsWith("gw/")) {
    const gateway = data.agents?.gateways.find(x => x.id === g.client.split("/")[1])
    return "OpenClaw · " + (gateway ? gateway.name : "unpaired gateway")
  }
  return g.client.startsWith("openclaw/") ? "OpenClaw" : "Lab client · self-reported"
}

// Read what the owner is approving from the grant's saved scope, never from the role
// or provider name. Anything unexpected hides the scope and disables approval.
// An MCP grant opens the protocol's handshake and one tool call. The console shows it only when the
// policy opens exactly that: the fixed methods once each, and tools/call for the grant's own tool.
const mcpMethods = ["initialize", "notifications/initialized", "tools/list", "tools/call"]
function mcpView(s, endpoint) {
  const m = s.mcp, rule = m?.rule
  if (!rule || typeof rule.tool !== "string" || !rule.tool || m.host !== endpoint.host || m.port !== endpoint.port) return
  const allows = endpoint.rules.map(r => r.allow)
  if (allows.length !== mcpMethods.length || mcpMethods.some(method => allows.filter(a => a?.method === method).length !== 1)) return
  for (const a of allows) {
    const keys = Object.keys(a).sort().join()
    if (a.method === "tools/call" ? keys !== "method,tool" || Object.keys(a.tool).join() !== "any" : keys !== "method") return
  }
  const tools = allows.find(a => a.method === "tools/call").tool.any
  if (!Array.isArray(tools) || tools.length !== 1 || tools[0] !== rule.tool) return
  const args = Object.entries(rule.arguments ?? {})
  if (!args.every(([k, v]) => k && Array.isArray(v) && v.length && v.every(x => ["string", "number", "boolean"].includes(typeof x) && String(x)))) return
  return { tool: rule.tool, args: args.map(([k, v]) => [k, v.map(String)]) }
}

// A website login opens whole websites, per method, in two phases: Pirlo signs in while the password is
// bound, then the agent works without it. Shown only when both saved policies say exactly that.
function webView(s, provider, rules) {
  const w = s.web, during = Object.entries(w.policy.network_policies)
  if (during.length !== 1 || during[0][0] !== provider || w.title !== s.service) return
  const list = v => Array.isArray(v) && v.length && v.every(x => typeof x === "string" && x) && new Set(v).size === v.length
  if (!list(w.hosts) || !list(w.passwordHosts) || !w.passwordHosts.every(h => w.hosts.includes(h))) return
  if (![w.start, w.signin].every(u => u.startsWith("https://") && w.hosts.includes(new URL(u).host)) || typeof w.user !== "string" || !w.user) return
  const at = e => e.host + (e.port === 443 ? "" : ":" + e.port)
  const same = endpoints => endpoints.length === w.hosts.length && endpoints.every((e, i) => at(e) === w.hosts[i]
    && e.protocol === "rest" && e.enforcement === "enforce" && Array.isArray(e.rules) && e.rules.length
    && e.rules.every(r => Object.keys(r).join() === "allow" && Object.keys(r.allow).sort().join() === "method,path" && r.allow.path === "/**"
      && typeof r.allow.method === "string"))
  const allowed = rules.endpoints, signing = during[0][1].endpoints
  if (!same(allowed) || !same(signing)) return
  // The password goes only where the login says, and the agent's own policy has none.
  if (JSON.stringify(allowed).includes("credential") || !signing.every(e => w.passwordHosts.includes(at(e))
    ? e.credential_binding?.provider === provider : !e.credential_binding && !e.request_body_credential_rewrite)) return
  const routes = allowed[0].rules.map(r => r.allow)
  if (!allowed.every(e => JSON.stringify(e.rules) === JSON.stringify(allowed[0].rules))) return
  if (![s.service, s.title, s.description, s.output].every(v => typeof v === "string" && v)) return
  const [host, port = "443"] = new URL(w.start).host.split(":")
  return { provider, host, port: Number(port), routes, web: w, writes: routes.some(r => !["GET", "HEAD", "OPTIONS"].includes(r.method)) }
}

function scopeView(g) {
  try {
    const s = g.scope
    const policies = Object.entries(s.policy.network_policies)
    if (policies.length !== 1) return
    const [provider, rules] = policies[0]
    if (s.web) return webView(s, provider, rules)
    if (!Array.isArray(rules.endpoints) || rules.endpoints.length !== 1) return
    const [endpoint] = rules.endpoints
    const mcp = endpoint.protocol === "mcp" || s.mcp ? mcpView(s, endpoint) : undefined
    if ((endpoint.protocol === "mcp" || s.mcp) && !(mcp && endpoint.protocol === "mcp")) return
    const routes = mcp ? [] : endpoint.rules.map(r => r.allow)
    const values = s.values ?? {}
    if (typeof values !== "object" || Array.isArray(values)) return
    const text = [s.service, s.title, s.description, s.output, endpoint.host, provider,
      ...routes.flatMap(r => [r.method, r.path]), ...Object.entries(values).flat(2)]
    if (!(mcp || routes.length) || !text.every(v => typeof v === "string" && v) || !Number.isInteger(endpoint.port)
        || endpoint.credential_binding?.provider !== provider) return
    // A tool call can change things on the other side, so MCP grants count as writes.
    return { provider, host: endpoint.host, port: endpoint.port, routes, mcp,
      writes: !!mcp || routes.some(r => r.method !== "GET" && r.method !== "HEAD") }
  } catch {}
}
// The values an MCP grant lets the agent pass, by argument: "camera: front_door".
const mcpValues = view => view?.mcp ? view.mcp.args.map(([k, v]) => [k, v.join(", "), v.length > 1]) : []
const mcpLine = view => mcpValues(view).map(([k, v, broad]) =>
  `<span class="value${broad ? " broad" : ""}">${escapeText(k)}: <strong>${escapeText(v)}</strong></span>`).join("")
const mcpNote = view => mcpValues(view).some(([, , broad]) => broad)
  ? `<p class="broad-note">The agent may use any listed value on each call during this grant.</p>` : ""
// A website grant: which site, as whom, and what the browser may do there.
const webLine = view => view?.web ? [["Website", new URL(view.web.start).host], ["Signed in as", view.web.user]]
  .map(([k, v]) => `<span class="value">${k}: <strong>${escapeText(v)}</strong></span>`).join("") : ""
const webNote = view => !view?.web ? "" : view.writes
  ? `<p class="broad-note">The agent can do anything this account can do on the site: send, buy, change and delete.</p>`
  : `<p class="note">The agent can open any page of the account. Sending forms is blocked.</p>`
const scopeTitle = g => scopeView(g) ? g.scope.title : "Scope unavailable"
// What the agent named in its request, as the device names it: "Camera: Driveway".
const inputTitle = (g, k) => data.vault?.adapters.find(a => a.service === g.scope.serviceId)?.inputs?.[k]?.title ?? k
// A list of values or "*" (any value) opens more than one: shown plainly, so a broad request is never hidden.
const broadValue = v => v === "*" || Array.isArray(v)
const requestValues = g => Object.entries(g.scope.values ?? {}).map(([k, v]) => [inputTitle(g, k),
  g.names?.[k] ?? (v === "*" ? "Any" : Array.isArray(v) ? v.join(", ") : v), broadValue(v) && (v === "*" ? "any" : "list")])
const valuesLine = g => requestValues(g).map(([t, v, broad]) =>
  `<span class="value${broad ? " broad" : ""}">${escapeText(t)}: <strong>${escapeText(v)}</strong></span>`).join("")
const broadNote = g => {
  const broad = requestValues(g).filter(([, , b]) => b).map(([t, , b]) => "any " + t.toLowerCase() + (b === "list" ? " shown" : ""))
  return broad.length ? `<p class="broad-note">The agent may use ${escapeText(broad.join(" and "))}, as often as it needs during this grant.</p>` : ""
}
const unreadable = "Can't show what this asks for. Approval is off."

function scopeInfo(g, view) {
  const requested = g.state === "requested"
  const presets = [15, 30, 60, 90, 120, 180, 240].filter(s => s < g.requestedSeconds)
  const output = g.scope.output
  return `<details id="scope-${g.id}"><summary><span class="show">See details</span><span class="hide">Hide details</span> ${icon("chevron")}</summary>
    ${requested && presets.length ? `<label class="shorten">Allow for
      <select id="duration-${g.id}">
        <option value="${g.requestedSeconds}">${duration(g.requestedSeconds)} (requested)</option>
        ${presets.reverse().map(s => `<option value="${s}">${duration(s)}</option>`).join("")}
      </select></label>` : ""}
    <p>${escapeText(g.scope.description)}</p>
    <dl>
    <dt>Service</dt><dd>${escapeText(g.scope.service)}</dd>
    ${requestValues(g).map(([t, v]) => `<dt>${escapeText(t)}</dt><dd>${escapeText(v)}</dd>`).join("")}
    ${mcpValues(view).map(([k, v]) => `<dt>${escapeText(k)}</dt><dd>${escapeText(v)}</dd>`).join("")}
    ${view.web ? `<dt>Websites</dt><dd>${view.web.hosts.map(escapeText).join("<br>")}</dd>
    <dt>Password</dt><dd>OpenShell sends it only to ${escapeText(view.web.passwordHosts.join(", "))}, while Pirlo signs in. The agent never has it.</dd>
    <dt>Afterwards</dt><dd>Pirlo deletes the browser and its session. If the agent copied the session, the website may accept it until it ends there.</dd>` : ""}
    <dt>Purpose</dt><dd>${escapeText(g.asserted.purpose)}</dd>
    <dt>How it runs</dt><dd>${escapeText(output)}</dd>
    <dt>Requested</dt><dd>${duration(g.requestedSeconds)}</dd>
    ${requested ? `<dt>Decide in</dt><dd data-until="${g.decisionDue}"></dd>` : ""}
    </dl>
    <details id="technical-${g.id}"><summary>Technical details ${icon("chevron")}</summary><dl>
    <dt>Identity</dt><dd>${requester(g)}</dd>
    <dt>Agent</dt><dd>${escapeText(g.asserted.agent)}</dd>
    <dt>Task</dt><dd>${escapeText(g.asserted.task)}</dd>
    <dt>Sandbox</dt><dd>${escapeText(g.sandbox)}</dd>
    <dt>Destination</dt><dd>${escapeText(view.host)}:${view.port}</dd>
    <dt>Provider</dt><dd>${escapeText(view.provider)}</dd>
    ${view.mcp ? `<dt>MCP tool</dt><dd><code>tools/call ${escapeText(view.mcp.tool)}</code></dd>`
      : `<dt>Routes</dt><dd>${view.routes.map(r => `<code>${escapeText(r.method)} ${escapeText(r.path)}</code>`).join("<br>")}</dd>`}
    <dt>Grant</dt><dd>${g.id}</dd><dt>Revision</dt><dd>${escapeText(g.revision)}</dd>
    </dl></details></details>`
}

function requestCard(g) {
  const view = scopeView(g)
  // Nothing decided yet for this agent and operation: the owner's answer can become the rule.
  const first = g.policy?.mode === "first"
  const duplicate = data.grants.some(other => other.id !== g.id && other.state === "requested"
    && other.asserted.agent === g.asserted.agent && requester(other) === requester(g))
  return `<article id="grant-${g.id}" class="panel request">
    <div class="identity"><span class="glyph">${icon(view?.writes ? "write" : "status")}</span>
      <div><h2>${escapeText(roleName(g.asserted.agent))}</h2>
      <small>${requester(g)}${duplicate ? " · #" + g.id.slice(-6) : ""}</small></div>
    </div>
    ${view ? `<p class="operation"><strong>${escapeText(g.scope.title)}</strong> · ${escapeText(g.scope.service)}</p>
    ${requestValues(g).length ? `<p class="values">${valuesLine(g)}</p>${broadNote(g)}` : ""}
    ${view.mcp && view.mcp.args.length ? `<p class="values">${mcpLine(view)}</p>${mcpNote(view)}` : ""}
    ${view.web ? `<p class="values">${webLine(view)}</p>${webNote(view)}` : ""}
    <div class="terms">
      <span class="duration">${icon("clock")}<span>${duration(g.requestedSeconds)}</span></span>
      ${scopeInfo(g, view)}
    </div>` : `<p class="warn">${unreadable}</p>`}
    ${first ? `<div class="first"><p>First request. Approve lets ${escapeText(roleName(g.asserted.agent))} ask again.</p>
      <button class="never" data-action="never" data-id="${g.id}">Never allow this</button></div>` : ""}
    <div class="actions">
      <button class="secondary" data-action="deny" data-id="${g.id}">Deny</button>
      ${view ? `<button class="primary" data-action="approve" data-id="${g.id}">${icon("check")} Approve</button>` : ""}
    </div>
  </article>`
}

function grantCard(g) {
  if (g.state === "requested") return requestCard(g)
  const view = scopeView(g)
  const running = ["approved", "provisioning", "active"].includes(g.state)
  const warning = g.state === "cleanup_unconfirmed" ? "Removal not confirmed. Access may still work. Retrying."
    : g.state === "closing" && !g.step ? "Closing…" : ""
  const setup = ["approved", "provisioning", "closing"].includes(g.state) && g.step ? progress(g, "") : ""
  return `<article id="grant-${g.id}" class="panel">
    <div class="meta">${pill(g.state)}
    ${running ? `<span>Closes in <strong data-until="${g.deadline}"></strong></span>` : ""}</div>
    <h2>${escapeText(roleName(g.asserted.agent))}</h2>
    <p>${view ? [g.scope.service, g.scope.title, ...requestValues(g).map(([, v]) => v), ...mcpValues(view).map(([k, v]) => k + ": " + v)].map(escapeText).join(" · ") : "Can't show what this is for."}</p>
    <small>${requester(g)} · #${g.id.slice(-6)}${g.policy?.mode === "auto" ? " · automatic" : ""}</small>
    ${warning ? `<p class="warn">${warning}</p>` : ""}${setup}
    ${!running && !warning && g.reason ? `<p>${labels[g.state]} · ${escapeText(g.reason.replaceAll("_", " "))}</p>` : ""}
    ${view ? scopeInfo(g, view) : ""}
    ${running ? `<div class="actions"><button class="danger" data-action="revoke" data-id="${g.id}">Revoke access</button></div>` : ""}
  </article>`
}

const outcomes = {
  ok: "Working", key_rejected: "Key rejected", denied: "Denied by policy", upstream_error: "Service error",
  unreachable: "Unreachable", tls: "Certificate not trusted", unexpected_status: "Unexpected reply",
  setup_failed: "Check failed", cleanup_unconfirmed: "Cleanup unconfirmed",
  changed_outside_pirlo: "Changed outside Pirlo", rotate_failed: "Replace unconfirmed", remove_failed: "Removal unconfirmed",
  openshell_error: "OpenShell refused", pending: "In progress", cleanup_needed: "Key may still be in OpenShell",
  foreign_provider: "Replaced outside Pirlo", certificate_changed: "Certificate changed",
  service_changed: "Service updated",
  password_rejected: "Password refused", needs_code: "Asks for a code", no_form: "No sign-in form found",
  unsupported_form: "Form not supported", password_elsewhere: "Password goes elsewhere", elsewhere: "Opens another website",
  not_signed_in: "Still asks to sign in",
}
// What a website check found, and what the owner can do about it.
const signinText = {
  password_rejected: "The website refused the user name or password. Pirlo stops here, so the account doesn't get locked.",
  needs_code: "The website asks for a code or another check after the password. Pirlo can't sign in to accounts that need one.",
  no_form: "Pirlo found no user name and password form. Edit the login and give the address of the sign-in page.",
  unsupported_form: "The website sends the password in a way OpenShell can't fill in. This website can't be used.",
  elsewhere: "The website opened a different address. Edit the login and add that address if it belongs to the website.",
  not_signed_in: "The password was accepted, but the start page still asks to sign in. Edit the login and check both addresses.",
  tls: "OpenShell can't verify the website's certificate.",
  unreachable: "OpenShell can't reach the website. Check the address. Websites on your own network don't work yet.",
  upstream_error: "The website answered with an error. Try again later.",
  setup_failed: "The check didn't finish. If this was the first one, OpenShell may still be downloading the browser. Try again.",
}
const actions = { adding: "Adding", added: "Added", rotated: "New key", removed: "Removed", tested: "Checked",
  blocked: "Blocked", add_failed: "Add failed", fields_set: "Picked", trusted: "Certificate trusted", lists_read: "Lists read",
  login_changed: "Login changed" }
const adapterOf = service => data.vault?.adapters.find(a => a.service === service)
const grouped = hex => hex.slice(0, 16).toUpperCase().match(/.{4}/g).join(" ")

// A check sandbox's current step, in words, while it runs.
function progress(item, fallback) {
  const s = item?.step
  if (!s || typeof s.text !== "string" || !Number.isInteger(s.n) || !Number.isInteger(s.of))
    return `<p class="waiting">${escapeText(fallback)}</p>`
  return `<p class="waiting" role="status">${escapeText(s.text)}…<small>Step ${s.n} of ${s.of}</small></p>`
}

function itemState(item) {
  if (item.pinFailed) return ["warn", "Certificate changed"]
  if (item.mismatch) return ["warn", "Blocked"]
  if (item.missing.length) return ["warn", "Unfinished"]
  if (["test", "choices"].includes(item.busy)) return ["", "Checking…"]
  if (!item.test) return ["", "Not checked"]
  return [item.test.result === "ok" ? "ok" : "warn", outcomes[item.test.result] ?? "Unknown"]
}

function itemLabel(item) {
  if (item.web) return new URL(item.web.start).host + " · " + item.web.user
  const named = Object.keys(item.fields).filter(k => item.names?.[k]).map(k => item.names[k])
  return [...(named.length ? named : Object.values(item.fields)), item.host].join(" · ")
}

// Websites the last check saw the pages ask for, beyond the login's own.
const wanted = item => item.test?.refused ?? []

function vaultItem(v, item) {
  const a = adapterOf(item.service)
  const [tone, state] = itemState(item)
  const secret = item.web ? "password" : "key"
  const fix = item.pinFailed ? `<button class="primary" data-action="vault-check" data-item="${item.id}">Check certificate</button>`
    : item.missing.length && !item.mismatch ? `<button class="primary" data-action="vault-finish" data-item="${item.id}">Finish</button>`
    : item.web && item.test?.host && !item.busy ? `<button class="primary" data-action="login-review" data-item="${item.id}">Review</button>` : ""
  const problem = item.web && item.test && item.test.result !== "ok" && !item.busy && !item.mismatch ? signinText[item.test.result] : ""
  return `<article class="panel item" id="vault-${item.id}"${item.busy && item.busy !== "cleanup" ? ' aria-busy="true"' : ""}>
    <div class="line"><span><strong>${escapeText(item.web?.title ?? a?.title ?? item.service)}</strong><small>${escapeText(itemLabel(item))}</small></span>
    <span class="state ${tone}">${escapeText(state)}</span></div>
    ${item.mismatch ? `<p class="warn">OpenShell changed. Replace the ${secret} or remove it.</p>` : ""}
    ${problem ? `<p>${problem}</p>` : ""}
    ${item.web && !item.busy && item.test.result === "ok" && wanted(item).length ? `<button type="button" class="link" data-action="login-review" data-item="${item.id}">Its pages also use ${count(wanted(item).length, "other website")}</button>` : ""}
    ${item.busy === "cleanup" ? `<p class="warn">Removing a check sandbox…</p>` : ""}
    ${["test", "choices"].includes(item.busy) ? progress(item, "Checking…") : ""}
    <div class="actions">${fix}<button class="secondary" data-action="vault-test" data-item="${item.id}">Check</button>
    ${item.web ? `<button class="secondary" data-action="login-edit" data-item="${item.id}">Edit</button>` : ""}
    <button class="secondary" data-action="vault-rotate" data-item="${item.id}">New ${secret}</button>
    <button class="danger" data-action="vault-remove" data-item="${item.id}">Remove</button></div></article>`
}

// Website logins come with Pirlo, so the owner can add one without visiting the catalog first.
const loginsOpen = () => !!data.catalog && !data.catalog.locked
  && data.catalog.natives.some(n => n.entry === "web" && ["available", "registered", "configured"].includes(n.state))
const loginButton = () => loginsOpen() ? `<button class="secondary wide" data-action="login-add">${icon("plus")} Add a website login</button>` : ""
const keyAdapters = () => (data.vault?.adapters ?? []).filter(a => !a.web)

function vault() {
  if (wiz && !data.vault) return wizard({ adapters: [], items: [] })
  if (!data.vault) return `${loginButton()}${catalogLink()}<article class="panel"><h2>${escapeText(data.service)}</h2><p>Key held by OpenShell.</p></article>`
  const v = data.vault
  if (wiz) return wizard(v)
  const events = v.events.slice(-8).reverse().map(e => `<p class="line"><span><strong>${actions[e.action] ?? escapeText(e.action)}</strong>
    <small>${stamp(e.at)}${e.result !== "ok" ? " · " + escapeText(outcomes[e.result] ?? e.result) : ""}</small></span></p>`).join("")
  return `${v.items.map(item => vaultItem(v, item)).join("")}
    ${keyAdapters().length ? `<button class="primary" data-action="vault-add">${icon("plus")} Add a key</button>` : ""}
    ${loginButton()}
    ${catalogLink()}
    ${events ? `<details class="panel" id="vault-history"><summary>History ${icon("chevron")}</summary>${events}</details>` : ""}`
}

// The add flow. Each step is one decision; Pirlo looks up everything it can.
function startWizard(item) {
  const adapters = keyAdapters()
  wiz = item ? { step: "pick", service: item.service, host: item.host, port: item.port, item: item.id, values: {} }
    : { step: adapters.length > 1 ? "service" : "device", service: adapters[0].service, values: {} }
  if (wiz.step === "device") findDevices()
  advance()
  render()
}

// A website login: one form, then the check. `item` edits a saved one.
function startLogin(item) {
  wiz = { step: "login", service: "web", values: {}, ...(item ? { item: item.id } : {}),
    form: item ? { ...item.web, hosts: item.web.hosts.join("\n") } : { start: "", signin: "", user: "", title: "", hosts: "" } }
  location.hash = "vault"
  render()
}

// The check's result, with what it found.
function reviewLogin(item) {
  wiz = { step: "test", service: item.service, item: item.id, values: {}, tested: item.revision }
  render()
}

// A saved login with a few websites added: the same revision rules as any other change to it.
function allowWebsites(hosts, passwordHosts) {
  const w = wiz
  const item = data.vault.items.find(i => i.id === w.item)
  if (!item) return
  const web = { ...item.web, hosts: [...new Set([...item.web.hosts, ...hosts])], ...(passwordHosts ? { passwordHosts } : {}) }
  w.stale = item.revision
  return vaultCall("vault/" + item.id + "/login", { web }, "", vaultErrors, () => {
    advance()
    render()
  })
}

const webAddress = text => !text || /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : "https://" + text

async function findDevices() {
  const a = adapterOf(wiz.service)
  wiz.port = a.ports[0]
  if (a.hosts !== "private-ip") {
    wiz.devices = a.hosts.map(host => ({ host, name: host, model: "" }))
    return
  }
  wiz.devices = null
  const w = wiz
  try {
    w.devices = (await api("vault/discover")).devices
  } catch {
    w.devices = []
  }
  if (wiz === w) render()
}

async function chooseDevice(host, name) {
  const w = wiz
  const a = adapterOf(w.service)
  Object.assign(w, { host, name: name || host, port: Number($("#wiz-port")?.value ?? a.ports[0]), error: "" })
  if (a.hosts !== "private-ip") {
    w.step = "key"
    return render()
  }
  w.step = "trust"
  w.cert = undefined
  render()
  try {
    const cert = await api("vault/inspect", { host: w.host, port: w.port })
    if (wiz !== w) return
    if (cert.unreachable) {
      w.step = "device"
      w.error = "Can't reach " + host + "."
    } else if (cert.verified) w.step = "key"
    else w.cert = cert
  } catch {
    if (wiz !== w) return
    w.step = "device"
    w.error = "Check the address."
  }
  render()
}

// Fire one call the flow needs, then refresh. Taps stay free; a failure is shown in the flow.
async function step(path, payload, then) {
  const w = wiz
  try {
    const result = await api(path, payload)
    if (wiz === w) w.error = ""
    if (then && wiz === w) then(result)
  } catch (error) {
    if (wiz === w) w.error = vaultErrors[error.message] ?? "Not confirmed. Try again."
  }
  await sync(true)
}

// Move the flow on as the controller reports progress.
function advance() {
  const w = wiz
  const v = data?.vault
  if (!w || !v) return
  if (w.step === "drop") {
    const d = v.drop
    if (d?.state === "done" && d.item) Object.assign(w, { step: "pick", item: d.item })
    else if (d?.state === "failed" || !d) Object.assign(w, { step: "key", error: d ? "Not saved. Try again." : "Expired. Try again." })
  }
  if (!["pick", "test"].includes(w.step)) return
  const item = v.items.find(i => i.id === w.item)
  if (!item) {
    wiz = undefined
    return
  }
  const a = adapterOf(item.service)
  if (w.step === "pick") {
    w.field = Object.keys(a.fields).find(k => !Object.hasOwn(item.fields, k) && !Object.hasOwn(w.values, k))
    const f = a.fields[w.field]
    // Read each list once per key: a replaced key reads it again.
    const ask = w.field + ":" + item.revision
    if (f?.choices && !item.busy && w.asked !== ask) {
      Object.assign(w, { asked: ask, before: item.picked?.at ?? 0 })
      step("vault/" + item.id + "/choices", { field: w.field })
    }
    if (w.field || w.saving) return
    if (Object.keys(w.values).length) {
      w.saving = true
      step("vault/" + item.id + "/fields", { fields: { ...item.fields, ...w.values } }, () => {
        // Picking starts a new revision, which is checked again: wait for it before reading the result.
        Object.assign(w, { values: {}, saving: false, step: "test", stale: item.revision })
        advance()
      }).finally(() => { w.saving = false })
      return
    }
    w.step = "test"
  }
  if (w.stale === item.revision) return
  // A website that works can still miss parts of its pages: show which before moving on.
  if (item.web && item.test?.result === "ok" && !item.busy && wanted(item).length && !w.seen) return
  if (item.test?.result === "ok" && !item.busy) {
    // Without paired agents there is no one to allow: the key is ready.
    if (data.agents) w.step = "agents"
    else {
      wiz = undefined
      message("Added")
    }
    return
  }
  if (!item.busy && w.tested !== item.revision) {
    w.tested = item.revision
    step("vault/" + item.id + "/test", {})
  }
}

function wizard(v) {
  const w = wiz
  const a = adapterOf(w.service) ?? { title: "Website login", fields: {}, ports: [] }
  const item = v.items.find(i => i.id === w.item)
  const head = (title, sub) => `<span class="eyebrow">${escapeText(a.title)}</span><h2>${title}</h2>${sub ? `<p>${sub}</p>` : ""}`
  const cancel = `<button type="button" class="secondary" data-action="wiz-cancel">Cancel</button>`
  const error = w.error ? `<p class="warn" role="alert">${escapeText(w.error)}</p>` : ""
  const row = (action, data, title, sub = "") => `<button type="button" class="line choice-row" data-action="${action}" ${data}>
    <span><strong>${escapeText(title)}</strong>${sub ? `<small>${escapeText(sub)}</small>` : ""}</span>${icon("chevron")}</button>`
  const wait = text => `<p class="waiting">${escapeText(text)}</p>`
  let body = ""
  if (w.step === "service") body = `<h2>Add a key</h2>
    ${keyAdapters().map(x => row("wiz-service", `data-service="${escapeText(x.service)}"`, x.title)).join("")}
    <div class="actions">${cancel}</div>`
  if (w.step === "device") {
    const local = a.hosts === "private-ip"
    const list = w.devices === null ? wait("Looking for consoles…")
      : w.devices.map(d => row("wiz-device", `data-host="${escapeText(d.host)}" data-name="${escapeText(d.name)}"`,
        d.name, d.host + (d.model && d.model !== d.name ? " · " + d.model : ""))).join("") || (local ? "<p>None found.</p>" : "")
    body = `${head(local ? "Pick the console" : "Pick the host")}${error}
      ${a.ports.length > 1 ? `<label for="wiz-port">Port</label><select id="wiz-port">${a.ports.map(p => `<option>${p}</option>`).join("")}</select>` : ""}
      ${list}
      ${local ? `<form id="wiz-address" class="inline"><input id="wiz-host" inputmode="decimal" autocomplete="off" spellcheck="false"
        placeholder="Other address" aria-label="Other address" required><button class="secondary">Next</button></form>` : ""}
      <div class="actions">${cancel}</div>`
  }
  if (w.step === "trust") body = !w.cert ? head(escapeText(w.name)) + wait("Reading its certificate…") + `<div class="actions">${cancel}</div>`
    : `${head("Trust this console?")}
      <dl><dt>Device</dt><dd>${escapeText(w.name)}</dd><dt>Address</dt><dd>${escapeText(w.host)}</dd>
      <dt>Fingerprint</dt><dd><code>${grouped(w.cert.sha256)}</code></dd>
      <dt>Expires</dt><dd>${new Date(w.cert.notAfter).toLocaleDateString([], { year: "numeric", month: "short" })}</dd></dl>
      <div class="actions">${cancel}<button type="button" class="primary" data-action="wiz-trust">Trust</button></div>`
  if (w.step === "key") body = `<form id="wiz-key">${head(keyText(a).title, escapeText(w.name ?? w.host))}${error}
      <input id="vault-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="8" maxlength="${keyText(a).max}"
        aria-label="${keyText(a).title}" required>
      ${keyText(a).hint ? `<p>${keyText(a).hint}</p>` : ""}
      <div class="actions">${cancel}<button class="primary">Save</button></div>
      ${data.keyPage ? `<button type="button" class="link" data-action="wiz-pc">Paste it on your PC instead</button>` : ""}</form>`
  if (w.step === "login") {
    const f = w.form
    const input = (id, title, value, extra) => `<label for="${id}">${title}</label>
      <input id="${id}" autocomplete="off" autocapitalize="none" spellcheck="false" value="${escapeText(value)}" ${extra}>`
    body = `<form id="wiz-login" class="login-form">${item ? `<span class="eyebrow">${escapeText(item.web.title)}</span><h2>Edit this login</h2>`
      : "<h2>Add a website login</h2><p>Pirlo signs in for the agent. The agent never gets the password.</p>"}${error}
      ${input("login-start", "Website", f.start, 'inputmode="url" maxlength="1000" placeholder="www.example.com" required')}
      ${input("login-user", "User name or email", f.user, 'maxlength="200" required')}
      ${item ? "" : `<label for="login-password">Password</label>
      <input id="login-password" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" maxlength="256" required>`}
      <details id="login-more"${item ? " open" : ""}><summary>More options ${icon("chevron")}</summary>
      ${input("login-title", "Name in Pirlo", f.title ?? "", 'maxlength="60" placeholder="The website\'s address"')}
      ${input("login-signin", "Sign-in page, if it's a different address", f.signin === f.start ? "" : f.signin ?? "", 'inputmode="url" maxlength="1000"')}
      ${item ? `<label for="login-hosts">Websites the browser may open, one per line</label>
      <textarea id="login-hosts" rows="4" autocomplete="off" autocapitalize="none" spellcheck="false">${escapeText(f.hosts)}</textarea>` : ""}</details>
      <div class="actions">${cancel}<button class="primary">${item ? "Save and check" : "Save"}</button></div></form>`
  }
  if (w.step === "drop") body = `${head("Paste the key on your PC")}
      <p><code>${escapeText(data.keyPage)}</code></p><p>Open for <strong data-until="${v.drop?.expires ?? 0}"></strong></p>
      <div class="actions">${cancel}</div>`
  if (w.step === "pick" && item) {
    const f = a.fields[w.field]
    if (!f) body = head("Saving…")
    else if (!f.choices) body = `<form id="wiz-value">${head(escapeText(f.title))}${error}
      <input id="wiz-input" ${f.format === "digits" ? 'inputmode="numeric"' : ""} minlength="${f.min}" maxlength="${f.max}" autocomplete="off"
        autocapitalize="none" spellcheck="false" required value="${escapeText(f.default ?? "")}" aria-label="${escapeText(f.title)}">
      <div class="actions">${cancel}<button class="primary">Next</button></div></form>`
    else {
      const p = item.picked?.field === w.field && item.busy !== "choices" && item.picked.at > (w.before ?? 0) ? item.picked : undefined
      const failed = p && p.result !== "ok"
      body = `${head(escapeText(f.title))}${error}
        ${!p ? progress(item, "Reading the list with your key…") : failed ? `<p class="warn">${escapeText(outcomes[p.result] ?? "Check failed")}</p>`
          : p.options.map(o => row("wiz-pick", `data-value="${escapeText(o.id)}"`, o.label)).join("") || "<p>The list is empty.</p>"}
        <div class="actions">${cancel}${failed ? `<button type="button" class="secondary" data-action="vault-rotate" data-item="${item.id}">New key</button>
          <button type="button" class="primary" data-action="wiz-retry">Retry</button>` : ""}</div>`
    }
  }
  if (w.step === "test" && item?.web) body = loginCheck(w, item, error, cancel)
  if (w.step === "test" && item && !item.web) {
    const failed = !item.busy && item.test && item.test.result !== "ok" && w.tested === item.revision
    body = `${head("Checking the key")}${error}
      ${failed ? `<p class="warn">${escapeText(outcomes[item.test.result] ?? "Check failed")}</p>` : progress(item, "Checking…")}
      <div class="actions">${cancel}${failed ? `<button type="button" class="secondary" data-action="vault-rotate" data-item="${item.id}">New key</button>
        <button type="button" class="primary" data-action="wiz-retest">Retry</button>` : ""}</div>`
  }
  if (w.step === "agents") {
    const agents = (data.agents?.agents ?? []).filter(x => !x.removed)
    w.allowed ??= []
    // With first requests on, agents can already ask; this only sets Ask ahead for read-only operations.
    const first = data.agents?.firstAsk !== false
    body = `${head("Who can ask for it?", first ? "Optional. Any agent can ask the first time; you approve each request."
      : "Read-only. You approve each request.")}
      ${agents.map(x => `<button type="button" class="line choice-row" data-action="wiz-ask" data-agent="${x.id}"${w.allowed.includes(x.id) ? " disabled" : ""}>
        <span><strong>${escapeText(x.name)}</strong></span>${w.allowed.includes(x.id) ? `<span class="state ok">Can ask</span>` : icon("plus")}</button>`).join("")
        || "<p>No agents yet.</p>"}
      <div class="actions"><button type="button" class="primary" data-action="wiz-done">${first && !w.allowed.length ? "Skip" : "Done"}</button></div>`
  }
  return `<div class="panel wizard" id="wizard">${body || wait("…")}</div>`
}

// A website login's check while it runs, and what it found. Host names come from the website's pages, so
// they are shown as text and added only by the owner's tap.
function loginCheck(w, item, error, cancel) {
  const title = `<span class="eyebrow">${escapeText(item.web.title)}</span>`
  const t = item.test
  if (item.busy || !t || w.tested !== item.revision) return `${title}<h2>Signing in once to check</h2>${error}
    ${progress(item, "Checking…")}${item.step?.n === 1 ? "<p>The first time, OpenShell downloads the browser. That can take a few minutes.</p>" : ""}
    <div class="actions">${cancel}</div>`
  // After a refused password the next check waits for a new one: another try could lock the account.
  const others = t.result === "password_rejected" ? [] : wanted(item).filter(h => h !== t.host)
  const picks = others.length ? `<form id="login-allow"><p>${t.result === "ok" ? "Pages may look incomplete without these. " : ""}Its pages also asked for:</p>
    ${others.map((h, i) => `<label class="choice"><input type="checkbox" id="allow-${i}" value="${escapeText(h)}"><span><strong>${escapeText(h)}</strong></span></label>`).join("")}
    <p>The agent's browser can reach what you add. Skip ads and trackers.</p>
    <button class="secondary wide">Add the ticked ones and check again</button></form>` : ""
  if (t.result === "ok") return `${title}<h2>Signed in</h2>${error}${picks}
    <div class="actions"><button type="button" class="primary" data-action="login-next">Continue</button></div>`
  const elsewhere = t.result === "password_elsewhere" && t.host
  return `${title}<h2>${escapeText(outcomes[t.result] ?? "Check failed")}</h2>${error}
    ${elsewhere ? `<p>The sign-in page sends the password to <strong>${escapeText(t.host)}</strong>. Pirlo stopped it. Allow this only if you know that address belongs to the website.</p>
      <button type="button" class="secondary wide" data-action="login-password-host">Send the password to ${escapeText(t.host)}</button>`
      : `<p class="warn">${signinText[t.result] ?? escapeText(outcomes[t.result] ?? "The check failed.")}</p>`}
    ${picks}
    <div class="actions">${cancel}<button type="button" class="secondary" data-action="login-edit" data-item="${item.id}">Edit</button>
    ${t.result === "password_rejected" ? `<button type="button" class="primary" data-action="vault-rotate" data-item="${item.id}">New password</button>`
      : elsewhere ? "" : `<button type="button" class="primary" data-action="wiz-retest">Retry</button>`}</div>`
}

// Service catalog: native services that ship with Pirlo, and services imported from an OpenAPI
// description. Every label for an imported operation is Pirlo's own, built from its method and path.
// The description's prose is never sent to the console, so none of it can appear here.
function catalogLink() {
  if (!data.catalog || data.catalog.locked) return ""
  return `<a class="line panel" href="#catalog"><span><strong>More services</strong></span>${icon("chevron")}</a>`
}

const blockText = {
  external_ref: "Uses a reference outside the file. Pirlo never follows one.",
  own_server: "Names its own server.",
  path_chars: "The path has characters an exact route cannot hold.",
  partial_param: "A parameter shares a path segment with text.",
  empty_segment: "The path has an empty segment.",
  param_name: "A parameter name cannot become a field.",
  param_repeat: "A parameter appears twice.",
  path_secret_like: "The path looks like it holds a key.",
  method_override: "Declares a method-override parameter.",
  auth_unsupported: "Takes a key sent another way",
  method_unsupported: "Pirlo does not grant this method.",
  operation_invalid: "Pirlo cannot read this operation.",
  parameters_invalid: "Pirlo cannot read its parameters.",
  id_collision: "Its name collides with another operation.",
}
const authText = {
  http_bearer: "a bearer token", http_basic: "basic auth", http_other: "HTTP auth", oauth2: "OAuth 2",
  openidconnect: "OpenID Connect", mutualtls: "mutual TLS", apikey_query: "a key in the query", apikey_cookie: "a key in a cookie",
  apikey_other_header: "a key in another header", combined: "several schemes at once", supported: "the key you chose", api_key: "a key in X-API-Key",
  external_ref: "an external scheme", undefined_scheme: "an undefined scheme", unknown: "an unknown scheme", invalid: "an invalid requirement",
}
const noteText = {
  no_auth: () => "Describes no authentication",
  auth_optional: () => "Authentication optional",
  query_passthrough: n => "Query passes through unchecked: " + n.join(", "),
  header_passthrough: n => "Headers pass through unchecked: " + n.join(", "),
  cookie_passthrough: n => "Cookies pass through unchecked: " + n.join(", "),
  body_passthrough: () => "Body passes through unchecked",
  format_guessed: () => "Field format guessed",
  auth: n => "needs " + n.map(k => authText[k] ?? k).join(", "),
}
// How the owner's key is sent: the owner's choice, never the description's.
const wayText = { api_key: "API key (X-API-Key)", bearer: "Bearer token (Authorization)" }
// What a service's key is called, and how to paste it. The word Bearer is added for the owner.
const keyText = a => a?.scheme === "bearer" ? { title: "Bearer token", max: a.keyLimit,
  hint: "Paste the token alone, without the word Bearer." } : { title: "API key", max: a?.keyLimit ?? 512, hint: "" }
const wordBearer = (a, key) => a?.scheme === "bearer" && /^\s*bearer\s/i.test(key)
const refusals = {
  empty: "The file is empty.",
  too_large: "The description is larger than 1 MiB.",
  syntax: "Pirlo cannot read this file as JSON or YAML. Anchors, aliases and repeated keys are refused.",
  swagger2: "This is Swagger 2.0. Pirlo reads OpenAPI 3.0 and 3.1 only.",
  not_openapi: "This is not an OpenAPI 3.0 or 3.1 description.",
  no_paths: "The description has no paths.",
  too_many_operations: "The description has more than 512 operations.",
  destination: "Enter an https:// address with no user name, query or fragment.",
  destination_https: "The destination must use HTTPS.",
  destination_host: "Use a host name or one private (RFC 1918) address. Pirlo refuses public IP addresses, IPv6 literals, localhost, and .local or .internal names.",
  destination_port: "Use port 443, or a port from 1024 to 65535.",
  destination_path: "The base path must be plain segments, without encoding or wildcards.",
  selection: "Choose 1 to 32 operations Pirlo can import.",
  test: "Choose the key test: a read with no fields.",
  title: "Enter a name of up to 60 characters. It must not look like a key.",
  seconds: "Choose the longest grant.",
  fields: "Choose a format for each field.",
  generated_invalid: "These choices do not make a valid operations file.",
}
const warningText = {
  undeclared_behaviour: "Pirlo cannot tell whether the service honours method-override headers or query parameters the description leaves out. OpenShell checks only the method and path.",
  destination_unlisted: "The description does not list this destination.",
  field_conflict: "Operations disagree about a field's format. Check it below.",
  writes: "Some operations can change data.",
  private_address: "A private address: OpenShell may connect to that one address only.",
}
const catalogErrors = {
  "400": "Pirlo refused these choices. Check them and review again.",
  "404": "That service no longer exists.",
  "409": "This changed since you reviewed it, or the name is taken. Review it again.",
  "413": "The description is larger than 1 MiB.",
}
const serverNotes = {
  server_http: "lists an http:// server, which Pirlo will not use",
  server_variables: "lists a server with variables",
  server_relative: "lists a relative server",
  server_hidden: "lists a server Pirlo cannot show",
  no_servers: "lists no server",
}
const formats = { slug: "Lowercase letters, digits and dashes", digits: "Digits", hex: "Hexadecimal", uuid: "UUID" }
const mono = text => `<code>${escapeText(text)}</code>`

function nativeCard(n) {
  const web = n.destination?.hosts === "website"
  const where = web ? "websites you choose" : n.destination ? (n.destination.hosts === "private-ip" ? "a private address you enter" : n.destination.hosts.join(", "))
    + " · port " + n.destination.ports.join(", ") : ""
  const state = {
    available: web ? `<div class="actions"><button class="primary" data-action="login-add">Add a website login</button></div>`
      : `<div class="actions"><button class="primary" data-action="native-add" data-entry="${escapeText(n.entry)}">Add to Pirlo</button></div>`,
    registered: `<p>Added.</p>${n.update ? "<p>Newer version available: remove and add again.</p>" : ""}`,
    configured: "<p>Built in.</p>",
    in_use: `<p class="warn">Another service already uses the name ${escapeText(n.id)}.</p>`,
  }[n.state] ?? ""
  return `<article class="panel" id="native-${escapeText(n.entry)}">
    <h2>${escapeText(n.title)}</h2>
    <p>${count(n.operations.length, "operation")}${where ? " · " + escapeText(where) : ""}</p>
    <details><summary>Operations and routes ${icon("chevron")}</summary>${n.operations.map(o => `<p><strong>${escapeText(o.title)}</strong><br>
      ${escapeText(o.description)}<br>${o.routes.map(r => mono(r.method + " " + r.path)).join("<br>")}</p>`).join("")}</details>
    ${state}</article>`
}

function catalogHome(c) {
  const registered = c.registered.map(r => `<div class="line"><span><strong>${escapeText(r.title)}</strong>
      <small>${r.kind === "openapi" ? "Imported · " + escapeText(r.destination ?? "") : "Built in"} · ${count(r.keys, "key")}</small></span>
      ${r.keys ? "<small>Remove its keys first</small>" : `<button class="secondary" data-action="catalog-remove" data-id="${escapeText(r.id)}">Remove</button>`}</div>`).join("")
  const history = c.history.slice(-6).reverse().map(e => `<p class="line"><span><strong>${e.action === "registered" ? "Added" : "Removed"}
      · ${escapeText(e.title ?? e.service)}</strong><small>${stamp(e.at)} · ${e.kind === "openapi" ? "OpenAPI import" : "built in"}</small></span></p>`).join("")
  return `${c.natives.map(nativeCard).join("")}
    <form class="panel vault-form" id="import-form"><span class="eyebrow">Import an OpenAPI description</span><h2>Another API</h2>
      <label for="import-file">OpenAPI 3.0 or 3.1, JSON or YAML</label>
      <input id="import-file" type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml">
      <p>Takes an API key in X-API-Key or a bearer token, over HTTPS. You review everything before it's added.</p>
    </form>
    ${registered ? `<div class="panel"><span class="eyebrow">Added services</span>${registered}</div>` : ""}
    ${history ? `<div class="panel"><span class="eyebrow">Catalog history</span>${history}</div>` : ""}`
}

// The fields the chosen operations need, one per name, with the format the owner picked or Pirlo's guess.
function importFields(s) {
  const fields = new Map()
  for (const c of s.preview.candidates)
    if (s.selected.includes(c.key)) for (const f of c.fields) if (!fields.has(f.name)) fields.set(f.name, f)
  return [...fields.values()]
}

function importSelect(s) {
  const p = s.preview
  const usable = p.candidates.filter(c => !c.blocked)
  const blocked = p.candidates.filter(c => c.blocked)
  const notes = c => c.notes.map(n => noteText[n.code]?.(n.names ?? []) ?? n.code)
  const label = c => c.path === null ? "(path not shown)" : c.method + " " + c.path
  const servers = p.servers.map(x => mono(x.url)).join(" ")
  const remarks = p.serverNotes.map(n => serverNotes[n]).filter(Boolean)
  return `<div class="panel"><span class="eyebrow">OpenAPI ${escapeText(p.version)} · read by Pirlo</span><h2>Choose operations</h2>
      <p>${p.counts.importable} of ${count(p.counts.total, "operation")} can be imported.</p>
    </div>
    <form class="panel vault-form" id="import-select">
      <label for="import-title">Name in Pirlo</label>
      <input id="import-title" maxlength="60" autocomplete="off" required value="${escapeText(s.title)}">
      <label for="import-base">Destination, https://</label>
      <input id="import-base" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" required value="${escapeText(s.base)}">
      <p>${servers ? "The description suggests " + servers + ". It is unverified: check that this is the service you mean." : "Enter the service's address."}
        ${remarks.length ? " It also " + escapeText(remarks.join("; ")) + "." : ""}</p>
      <label for="import-auth">How your key is sent</label>
      <select id="import-auth">${data.catalog.importProfiles.map(x => `<option value="${x.auth}"${x.auth === p.auth.use ? " selected" : ""}>${wayText[x.auth]}</option>`).join("")}</select>
      <p>${p.auth.supported ? "The description lists this. Check it in the service's own documentation."
        : `<span class="warn">The description lists no key sent this way, so only operations that describe no authentication can be imported.</span>`}</p>
      <fieldset class="picks"><legend>Operations agents may request</legend>
      ${usable.map((c, i) => `<label class="choice"><input type="checkbox" id="import-op-${i}" data-key="${escapeText(c.key)}"${s.selected.includes(c.key) ? " checked" : ""}>
        <span><strong>${mono(label(c))}</strong><small>${c.writes ? "Can change data" : "Read"}${notes(c).map(n => " · " + escapeText(n)).join("")}</small></span></label>`).join("")
        || "<p>None of the operations can be imported.</p>"}
      </fieldset>
      ${importFields(s).map(f => `<label for="import-format-${escapeText(f.name)}">Format of ${escapeText(f.param)}</label>
        <select id="import-format-${escapeText(f.name)}" data-format="${escapeText(f.name)}">${Object.entries(formats).map(([value, title]) =>
          `<option value="${value}"${(s.formats[f.name] ?? f.format) === value ? " selected" : ""}>${title}</option>`).join("")}</select>`).join("")}
      <label for="import-test">Key test, one read with no fields</label>
      <select id="import-test">${usable.filter(c => c.testable).map(c => `<option value="${escapeText(c.key)}"${c.key === s.test ? " selected" : ""}>${escapeText(label(c))}</option>`).join("")
        || '<option value="">No read without fields</option>'}</select>
      <label for="import-seconds">Longest grant</label>
      <select id="import-seconds">${data.catalog.grantSeconds.map(x => `<option value="${x}"${x === s.seconds ? " selected" : ""}>${duration(x)}</option>`).join("")}</select>
      <div class="actions"><button type="button" class="secondary" data-action="import-cancel">Cancel</button>
      <button class="primary">Review</button></div>
    </form>
    ${blocked.length ? `<details class="panel"><summary>Not importable (${blocked.length}) ${icon("chevron")}</summary>
      ${blocked.map(c => `<p>${mono(label(c))}<br><small>${escapeText(blockText[c.blocked] ?? c.blocked)}${c.notes.length ? " · " + escapeText(notes(c).join(" · ")) : ""}</small></p>`).join("")}</details>` : ""}`
}

function importReview(s) {
  const r = s.review
  const d = r.destination
  return `<article class="panel" id="import-review"><span class="eyebrow">Review before adding</span><h2>${escapeText(r.title)}</h2>
    <dl><dt>Destination</dt><dd>${escapeText(d.host)}:${d.port}</dd>
    <dt>Base path</dt><dd>${d.basePath ? mono(d.basePath) : "None"}</dd>
    <dt>Key</dt><dd>${r.auth === "bearer" ? `Sent as ${mono(r.header + ": Bearer")} and your token` : "Sent whole in " + escapeText(r.header)}, held by OpenShell</dd>
    <dt>OpenShell profile</dt><dd>${escapeText(r.profile)}</dd>
    <dt>Key test</dt><dd>${mono(r.test.method + " " + r.test.route)}</dd>
    <dt>Longest grant</dt><dd>${duration(r.maxSeconds)}</dd>
    ${r.fields.map(f => `<dt>${escapeText(f.title)}</dt><dd>${escapeText(formats[f.format])}, ${f.min === f.max ? f.min : f.min + " to " + f.max} characters</dd>`).join("")}
    </dl>
    <h3>Operations agents may request</h3>
    ${r.operations.map(o => `<p>${mono(o.method + " " + o.route)}<br><small>${o.writes ? "Can change data" : "Read"}${o.notes
      .map(n => " · " + escapeText(noteText[n.code]?.(n.names ?? []) ?? n.code)).join("")}</small></p>`).join("")}
    ${r.warnings.map(w => `<p class="warn">${escapeText(warningText[w] ?? w)}</p>`).join("")}
    <form id="import-confirm">
      <label class="confirm"><input type="checkbox" id="import-ok" required>
        <span>I checked this destination and these routes.</span></label>
      <div class="actions"><button type="button" class="secondary" data-action="import-back">Back</button>
      <button class="primary">Add to Pirlo</button></div>
    </form></article>`
}

function catalog() {
  const c = data.catalog
  if (!c) return empty("vault", "Catalog unavailable", "")
  if (c.locked) return empty("vault", "Catalog closed", "This lab controller runs one fixed service.")
  if (importState?.review) return importReview(importState)
  if (importState?.preview) return importSelect(importState)
  return catalogHome(c)
}

// Copy what the owner entered into memory, so a re-render keeps it.
function captureImport() {
  if (!importState || importState.review || !$("#import-select")) return
  const s = importState
  s.title = $("#import-title").value
  s.base = $("#import-base").value.trim()
  s.selected = [...main.querySelectorAll("[data-key]")].filter(i => i.checked).map(i => i.dataset.key)
  s.test = $("#import-test").value
  s.seconds = Number($("#import-seconds").value)
  for (const select of main.querySelectorAll("[data-format]")) s.formats[select.dataset.format] = select.value
}

function importSelection(s) {
  const fields = Object.fromEntries(importFields(s).map(f => [f.name, s.formats[f.name] ?? f.format]))
  return { spec: s.spec, title: s.title, base: s.base, operations: s.selected, test: s.test, fields, seconds: s.seconds,
    auth: s.preview.auth.use }
}

async function readImport(input) {
  const file = input.files?.[0]
  input.value = ""
  if (!file) return
  // A UTF-8 file over this size cannot fit the controller's limit of 1,048,576 characters.
  if (file.size > 1048576 * 4) return message(refusals.too_large)
  const spec = await file.text()
  if (spec.length > 1048576) return message(refusals.too_large)
  vaultCall("catalog/openapi/preview", { spec }, "", catalogErrors, preview => {
    if (preview.refused) return message(refusals[preview.refused] ?? "Pirlo cannot import this file.")
    const test = preview.candidates.find(c => !c.blocked && c.testable)
    importState = { spec, preview, selected: [], formats: {}, title: "", seconds: 120,
      base: preview.servers[0]?.url ?? "https://", test: test?.key ?? "" }
    render()
    message(preview.counts.importable ? "Choose what agents may request." : "Nothing can be imported.")
  })
}

// Another way of sending the key can open other operations: read the description again, keep what still fits.
function changeImportAuth(auth) {
  const s = importState
  vaultCall("catalog/openapi/preview", { spec: s.spec, auth }, "", catalogErrors, preview => {
    if (preview.refused || importState !== s) return message(refusals[preview.refused] ?? "Pirlo cannot import this file.")
    const usable = preview.candidates.filter(c => !c.blocked)
    Object.assign(s, { preview, selected: s.selected.filter(key => usable.some(c => c.key === key)),
      test: (usable.find(c => c.testable && c.key === s.test) ?? usable.find(c => c.testable))?.key ?? "" })
    quiet()
    render()
  })
}

function nativeDialog(n) {
  modal.innerHTML = `<h2 id="dialog-title">Add ${escapeText(n.title)}?</h2>
    <p>Agents get nothing until you set a rule.</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="primary" id="confirm">Add</button></div>`
  $("#confirm").onclick = () => vaultCall("catalog/native", { entry: n.entry, revision: n.revision },
    n.title + " added", catalogErrors)
  modal.showModal()
}

function agentList(agents) {
  return agents.map(({name, origin, grants}) => `<article class="panel">
    <div class="eyebrow">${origin}</div><h2>${escapeText(roleName(name))}</h2>
    <p>${count(grants.length, "request")} · ${count(grants.filter(g => g.state === "active").length, "active grant")}</p>
    ${grants.length ? `<details><summary>Session history</summary>${grants.slice().reverse().map(g => grantLink(g)).join("")}</details>` : ""}
  </article>`).join("") || empty("agents", "No agents yet", "Configured OpenClaw roles and requesting lab agents will appear here.")
}

const HOURS = { 1: "1 hour", 8: "8 hours", 24: "24 hours", 168: "7 days" }
const until = ms => new Date(ms).toLocaleString([], { weekday: "short", hour: "numeric", minute: "2-digit" })

function ruleText(rule) {
  if (!rule) return data.agents?.firstAsk === false ? "Not decided · can't ask" : "Asks the first time"
  if (rule.mode === "never") return "Never"
  if (rule.mode === "auto") return "Automatic until " + until(rule.expires)
  return (rule.lapsed ? "Ask (automatic ended)" : "Ask every time") + " · up to " + duration(rule.seconds)
}

// One policy history entry as a sentence: who, what, and on which key.
function auditText(e) {
  const d = e.detail ?? {}
  const who = e.agentName ?? d.name ?? "An agent"
  const r = data.agents.resources.find(x => x.resource === d.resource)
  const what = (r?.operations[d.operation]?.title ?? d.operation ?? "an operation")
    + " on " + (r ? r.title + " · " + r.label : "a removed key")
  const mode = { never: "Never", ask: "Ask every time", auto: "Automatic" }
  const via = d.via === "first_request" ? " (first request)" : ""
  switch (e.action) {
    case "pairing_created": return "Pairing code created"
    case "pairing_refused": return "A pairing code was refused"
    case "paired": return `Gateway ${d.name ?? ""} paired`
    case "gateway_revoked": return `Gateway ${e.gatewayName ?? ""} unpaired`
    case "agent_enrolled": return `${who} joined with no access`
    case "agent_removed": return `${who} removed`
    case "rule_set": return `${who}: ${what} set to ${mode[d.mode] ?? d.mode}${via}`
    case "rule_cleared": return `${who}: ${what} ${d.reason === "operation_removed" ? "removed" : "back to not decided"}`
    case "first_ask_set": return `First-time requests turned ${d.on ? "on" : "off"}`
    case "automatic_ended": return `${who}: Automatic ended for ${what}; now Ask every time`
    default: return e.action.replaceAll("_", " ")
  }
}

// Paired mode: gateways, their agents, and one row per resource × operation for each agent.
function pairedAgents() {
  const a = data.agents
  const gateways = a.gateways.filter(g => !g.revoked)
  const pairing = `<button class="primary" data-action="pair">${icon("plus")} Pair a gateway</button>`
  const gatewayCards = gateways.map(g => `<article class="panel" id="gateway-${g.id}"><span class="eyebrow">Gateway</span>
    <h2>${escapeText(g.name)}</h2><p>${count(a.agents.filter(x => x.gateway === g.id).length, "agent")}</p>
    <div class="actions"><button class="danger" data-action="unpair" data-gateway="${g.id}">Unpair</button></div></article>`).join("")
  const cells = a.resources.flatMap(r => Object.entries(r.operations).map(([op, o]) => ({ r, op, o })))
  const agentCards = a.agents.map(agent => {
    const gateway = a.gateways.find(g => g.id === agent.gateway)
    const rows = cells.map(({ r, op, o }) => {
      const rule = a.rules.find(x => x.agent === agent.id && x.resource === r.resource && x.operation === op)
      return `<button class="line rule" data-action="rule" data-agent="${agent.id}" data-resource="${escapeText(r.resource)}" data-operation="${escapeText(op)}">
        <span><strong>${escapeText(o.title)}</strong><small>${escapeText(r.title)} · ${escapeText(r.label)}</small></span>
        <span class="mode ${rule ? rule.mode : "undecided"}">${escapeText(ruleText(rule))}</span></button>`
    }).join("")
    return `<article class="panel agent" id="agent-${agent.id}"><span class="eyebrow">${escapeText(gateway?.name ?? "Gateway")}</span>
      <h2>${escapeText(agent.name)}</h2>
      ${rows || "<p>No keys yet.</p>"}
      <div class="actions"><button class="secondary" data-action="agent-remove" data-agent="${agent.id}">Remove agent</button></div></article>`
  }).join("")
  const audit = a.audit.slice(-8).reverse().map(e => `<p class="line"><span><strong>${escapeText(auditText(e))}</strong>
    <small>${stamp(e.at)} · ${escapeText(e.actor)}</small></span></p>`).join("")
  const firstAsk = gateways.length ? `<article class="panel" id="first-ask"><label class="confirm">
    <input type="checkbox" data-action="first-ask"${a.firstAsk ? " checked" : ""}>
    <span><strong>Agents may ask for anything not decided</strong><small>You answer the first request. Never hides it.</small></span>
    </label></article>` : ""
  return `${alertsPanel()}${gatewayCards}${firstAsk}${agentCards || (gateways.length ? empty("agents", "No agents yet", "") : "")}${pairing}
    ${audit ? `<details class="panel" id="policy-history"><summary>History ${icon("chevron")}</summary>${audit}</details>` : ""}`
}

// Alerts on this device: Pirlo as a home-screen app that is told when a request waits. Tapping an
// alert opens the request card; the decision is still made here.
let alerts
const pushReady = () => !preview && window.isSecureContext && "serviceWorker" in navigator && "PushManager" in window
  && "Notification" in window
const appleBrowser = () => /iPhone|iPad|iPod/.test(navigator.userAgent) && !navigator.standalone
  && !matchMedia("(display-mode: standalone)").matches

async function loadAlerts() {
  if (!pushReady()) return alerts = { state: appleBrowser() ? "install" : "unsupported" }
  try {
    const registration = await navigator.serviceWorker.register("sw.js")
    const subscription = await registration.pushManager.getSubscription()
    // Keep the controller's list in step with this device, which may have been forgotten there.
    if (subscription) await api("push/subscribe", { endpoint: subscription.endpoint, keys: subscription.toJSON().keys })
    alerts = { state: subscription ? "on" : Notification.permission === "denied" ? "blocked" : "off" }
  } catch {
    alerts = { state: "unsupported" }
  }
}

function alertsPanel() {
  if (!alerts) {
    loadAlerts().then(() => { if (route()[0] === "agents") render() })
    alerts = { state: "loading" }
  }
  const text = {
    loading: ["Alerts on this device", "Checking…"],
    install: ["Get alerts on this iPhone", "Add Pirlo to your Home Screen first: tap Share, then Add to Home Screen, and open Pirlo from there."],
    unsupported: ["Alerts on this device", "This browser can't show Pirlo alerts."],
    blocked: ["Alerts are blocked", "Allow notifications for Pirlo in this device's settings, then come back."],
    off: ["Get an alert when an agent asks", "Tapping it opens the request here."],
    on: ["Alerts are on for this device", "You'll get one when an agent asks for something."],
  }[alerts.state]
  const buttons = alerts.state === "off" ? `<button type="button" class="primary" data-action="alerts-on">Turn on alerts</button>`
    : alerts.state === "on" ? `<button type="button" class="secondary" data-action="alerts-off">Turn off</button>
      <button type="button" class="secondary" data-action="alerts-test">Send a test</button>` : ""
  return `<article class="panel" id="alerts"><strong>${text[0]}</strong><small>${text[1]}</small>
    ${buttons ? `<div class="actions">${buttons}</div>` : ""}</article>`
}

async function alertsAction(action) {
  if (busy) return
  busy = true
  try {
    if (action === "alerts-on") {
      // Ask first, straight from the tap: some browsers only allow the prompt during a user gesture.
      const permission = await Notification.requestPermission()
      if (permission !== "granted") {
        alerts = { state: permission === "denied" ? "blocked" : "off" }
        return
      }
      const registration = await navigator.serviceWorker.register("sw.js")
      await navigator.serviceWorker.ready
      const { publicKey } = await api("push")
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0))
      const subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key })
      await api("push/subscribe", { endpoint: subscription.endpoint, keys: subscription.toJSON().keys })
      alerts = { state: "on" }
      message("Alerts on")
    } else if (action === "alerts-off") {
      const registration = await navigator.serviceWorker.getRegistration("sw.js")
      const subscription = await registration?.pushManager.getSubscription()
      if (subscription) {
        await api("push/unsubscribe", { endpoint: subscription.endpoint }).catch(() => {})
        await subscription.unsubscribe()
      }
      alerts = { state: "off" }
      message("Alerts off")
    } else {
      const { sent } = await api("push/test", {})
      message(sent ? "Test sent" : "The test did not reach this device")
    }
  } catch {
    message("Alerts could not be changed. Try again.")
  } finally {
    busy = false
    render()
  }
}

function pairingDialog(p) {
  modal.innerHTML = `<h2 id="dialog-title">Pairing code</h2>
    <p class="code" id="pairing-code">${escapeText(p.code)}</p>
    <p>Enter it on the gateway. Works once, for <strong data-until="${p.expires}"></strong>.</p>
    <div class="actions"><button class="primary" data-action="cancel" autofocus>Done</button></div>`
  modal.showModal()
  tick()
}

function ruleDialog(agentId, resource, operation) {
  const a = data.agents
  const agent = a.agents.find(x => x.id === agentId)
  const r = a.resources.find(x => x.resource === resource)
  const o = r?.operations[operation]
  if (!agent || !o) return
  const rule = a.rules.find(x => x.agent === agentId && x.resource === resource && x.operation === operation)
  const mode = rule?.mode ?? "undecided"
  // Signing in to a website takes up to a minute of the grant, so very short ones are not offered.
  const web = !!data.vault?.items.find(i => i.id === resource)?.web
  const lengths = [...new Set([30, 60, 120, 300, 600, 1800, 3600].filter(s => s < o.maxSeconds && (!web || s >= 120)).concat(o.maxSeconds))]
  const current = rule?.seconds ?? Math.min(web ? 300 : 120, o.maxSeconds)
  const choice = (value, title, detail) => `<label class="choice"><input type="radio" name="rule-mode" value="${value}"
    ${mode === value ? "checked" : ""}><span><strong>${title}</strong>${detail ? `<small>${detail}</small>` : ""}</span></label>`
  modal.innerHTML = `<form id="rule-edit" data-agent="${agentId}" data-resource="${escapeText(resource)}"
      data-operation="${escapeText(operation)}" data-revision="${escapeText(rule?.revision ?? "")}">
    <h2 id="dialog-title">${escapeText(agent.name)} · ${escapeText(o.title)}</h2>
    <p>${escapeText(r.title)} · ${escapeText(r.label)}</p>
    <fieldset><legend>Access</legend>
      ${choice("undecided", "Decide when it asks", "")}
      ${choice("never", "Never", "")}
      ${choice("ask", "Ask every time", "")}
      ${choice("auto", "Automatic", "No approval, until a time you pick.")}
    </fieldset>
    <label class="field" for="rule-seconds">Longest grant
      <select id="rule-seconds">${lengths.map(s => `<option value="${s}"${s === current ? " selected" : ""}>${duration(s)}</option>`).join("")}</select></label>
    <label class="field" for="rule-hours">Automatic until
      <select id="rule-hours">${a.automaticHours.map(h => `<option value="${h}">${HOURS[h] ?? h + " hours"} from now</option>`).join("")}</select></label>
    <label class="confirm"><input type="checkbox" id="rule-confirm"> <span>${escapeText(agent.name)} may start this without asking me until then.</span></label>
    <div class="actions"><button type="button" class="secondary" data-action="cancel">Cancel</button>
    <button class="primary">Save</button></div></form>`
  ruleFields()
  modal.showModal()
}

// Show only what the chosen mode needs. Automatic cannot be saved without its confirmation.
function ruleFields() {
  const mode = modal.querySelector("[name=rule-mode]:checked")?.value
  const show = (id, on) => { const el = $("#" + id).closest("label"); el.hidden = !on; $("#" + id).required = on && id === "rule-confirm" }
  show("rule-seconds", mode === "ask" || mode === "auto")
  show("rule-hours", mode === "auto")
  show("rule-confirm", mode === "auto")
  if (mode !== "auto") $("#rule-confirm").checked = false
}

function confirmDialog(title, text, label, onConfirm) {
  modal.innerHTML = `<h2 id="dialog-title">${title}</h2><p>${text}</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="danger" id="confirm">${label}</button></div>`
  $("#confirm").onclick = onConfirm
  modal.showModal()
}

function grantLink(g) {
  return `<a class="line" href="#grant/${g.id}"><span><strong>${escapeText(scopeTitle(g))}</strong>
    <small>${escapeText(g.sandbox)}</small></span>${pill(g.state)}</a>`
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
  const title = view === "grant" ? (single?.state === "requested" ? "Access request" : "Grant details") : Object.hasOwn(titles, view) ? titles[view] : ""
  const views = {
    grant: () => single ? grantCard(single) : empty("activity", "Not found", ""),
    approvals: () => requests.map(grantCard).join("") || empty("approvals", "All caught up", ""),
    active: () => live.map(grantCard).join("") || empty("active", "Nothing open", ""),
    agents: () => data.agents ? pairedAgents() : agentList(agents),
    vault, activity, catalog,
  }
  const previous = document.activeElement?.id
  const drafts = [...main.querySelectorAll("select")].map(el => [el.id, el.value])
  const expanded = [...main.querySelectorAll("details[id][open]")].map(el => el.id)
  $("#back").hidden = !title
  $("#back").href = view === "catalog" ? "#vault" : "#home"
  $("#lock").hidden = preview
  document.title = (title || "Owner console") + " · Pirlo"
  main.innerHTML = title
    ? `<div class="title"><h1>${title}</h1>${view === "approvals" && requests.length ? `<span class="count">${requests.length}</span>` : ""}</div><div class="stack">${views[view]()}</div>`
    : dashboard(requests, live, agents)
  for (const [name, value] of drafts) {
    const input = document.getElementById(name)
    if (input) {
      input.value = value
      updateDuration(input)
    }
  }
  for (const name of expanded) {
    const details = document.getElementById(name)
    if (details) details.open = true
  }
  if (previous) document.getElementById(previous)?.focus({ preventScroll: true })
  tick()
}

function updateDuration(select) {
  // Only a grant's terms show a duration; the Vault form has its own selects.
  const shown = select.closest(".terms")?.querySelector(".duration span")
  if (shown) shown.textContent = duration(Number(select.value))
}

modal.addEventListener("change", event => {
  if (event.target.name === "rule-mode") ruleFields()
})

main.addEventListener("change", event => {
  if (event.target.id === "import-file") return readImport(event.target)
  if (event.target.dataset.action === "first-ask") return vaultCall("settings/first-ask", { on: event.target.checked },
    event.target.checked ? "Agents can ask first" : "Agents can't ask first", policyErrors)
  // A different set of operations can need different fields: show their formats.
  if (event.target.closest("#import-select")) {
    captureImport()
    if (event.target.id === "import-auth") return changeImportAuth(event.target.value)
    if (event.target.dataset.key) render()
    return
  }
  if (event.target.matches("select")) updateDuration(event.target)
})

function confirmRevoke(g) {
  modal.innerHTML = `<h2 id="dialog-title">Revoke access?</h2>
    <p>${escapeText(roleName(g.asserted.agent))} · ${escapeText(scopeTitle(g))} · #${g.id.slice(-6)}</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="danger" id="confirm">Revoke</button></div>`
  $("#confirm").onclick = () => decide("revoke", g)
  modal.showModal()
}

async function decide(action, g) {
  if (busy || (action === "approve" && !scopeView(g))) return
  busy = true
  const current = ++generation
  modal.close()
  const revoke = action === "revoke"
  const first = g.policy?.mode === "first"
  const payload = revoke ? {} : { revision: g.revision, decision: action === "never" ? "deny" : action,
    ...(first && action === "approve" ? { remember: "ask" } : action === "never" ? { remember: "never" } : {}) }
  if (action === "approve") {
    const select = document.getElementById("duration-" + g.id)
    payload.seconds = select ? Number(select.value) : g.requestedSeconds
  }
  const card = document.getElementById("grant-" + g.id)
  card?.setAttribute("aria-busy", "true")
  try {
    await api("grants/" + g.id + (revoke ? "/revoke" : "/decision"), payload)
    if (current === generation) message(revoke ? "Cleanup requested" :
      roleName(g.asserted.agent) + (action === "approve" ? " approved" : action === "never" ? " set to Never" : " denied"))
  } catch (error) {
    if (current === generation) message(error.message === "409" ? "It changed or expired." : "Not confirmed. Check its state.")
  } finally {
    // Keep a quick second tap from landing on the next request as the list moves.
    if (!revoke) await new Promise(resolve => setTimeout(resolve, 400))
    if (current === generation) {
      await sync(true, true)
      card?.removeAttribute("aria-busy")
    }
  }
}

const vaultErrors = {
  "400": "Check what you entered.",
  "404": "It no longer exists.",
  "409": "Busy or in use. Close its access and try again.",
  "410": "Expired. Try again.",
  "502": "OpenShell didn't confirm it. Check the vault.",
}

const loginErrors = { ...vaultErrors, "409": "Pirlo already has this login, or it's in use. Close its access and try again." }

const policyErrors = {
  "400": "Check your choices.",
  "404": "It no longer exists.",
  "409": "It changed. Check it and try again.",
}

async function vaultCall(path, payload, done, errors = vaultErrors, then) {
  if (busy) return
  busy = true
  const current = ++generation
  modal.close()
  let outcome = done, result
  try {
    result = await api(path, payload)
  } catch (error) {
    outcome = error.reason ?? errors[error.message] ?? "Not confirmed. Check its state."
    if (wiz?.step === "login") wiz.error = outcome
  } finally {
    // Report only once the view is current and taps work again: a tap while busy is ignored.
    if (current === generation) {
      await sync(true, true)
      if (result && then) then(result)
      else message(outcome)
    } else busy = false
  }
}

function wizardTap(action, btn) {
  const w = wiz
  if (action === "wiz-cancel") {
    if (w.step === "drop") api("vault/drop/close", {}).catch(() => {})
    wiz = undefined
    return render()
  }
  if (action === "wiz-service") {
    Object.assign(w, { service: btn.dataset.service, step: "device" })
    findDevices()
    return render()
  }
  if (action === "wiz-device") return chooseDevice(btn.dataset.host, btn.dataset.name)
  if (action === "wiz-trust") {
    w.step = "key"
    return render()
  }
  if (action === "wiz-pc") return vaultCall("vault/drop", { service: w.service, host: w.host, port: w.port,
    ...(w.cert ? { pin: w.cert.sha256 } : {}) }, "", vaultErrors, () => {
    Object.assign(w, { step: "drop", error: "" })
    render()
  })
  if (action === "wiz-pick") {
    w.values[w.field] = btn.dataset.value
    advance()
    return render()
  }
  if (action === "wiz-retry") {
    w.asked = undefined
    advance()
    return render()
  }
  if (action === "wiz-retest") {
    w.tested = undefined
    advance()
    return render()
  }
  if (action === "wiz-ask") return step("rules/starter", { agent: btn.dataset.agent, resource: w.item }, () => {
    w.allowed.push(btn.dataset.agent)
  })
  if (action === "wiz-done") {
    wiz = undefined
    render()
    message("Added")
  }
}

// The console's certificate changed. Show the new one; trusting it opens the relay again.
async function checkCertificate(item) {
  if (!item) return
  let cert
  try {
    cert = await api("vault/inspect", { host: item.host, port: item.port })
  } catch {}
  if (!cert || cert.unreachable) return message("Can't reach " + item.host + ".")
  modal.innerHTML = `<h2 id="dialog-title">Trust the new certificate?</h2>
    <dl><dt>Address</dt><dd>${escapeText(item.host)}</dd><dt>Fingerprint</dt><dd><code>${grouped(cert.sha256)}</code></dd>
    <dt>Expires</dt><dd>${new Date(cert.notAfter).toLocaleDateString([], { year: "numeric", month: "short" })}</dd></dl>
    <p>Only if you changed the console's certificate.</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="primary" id="confirm">Trust</button></div>`
  $("#confirm").onclick = () => vaultCall("vault/" + item.id + "/trust", { pin: cert.sha256 }, "Trusted")
  modal.showModal()
}

const isLogin = id => !!data.vault?.items.find(i => i.id === id)?.web

function rotateDialog(id) {
  const login = isLogin(id)
  const { title, max, hint } = keyText(adapterOf(data.vault.items.find(i => i.id === id)?.service))
  modal.innerHTML = `<form id="vault-rotate" data-item="${id}"><h2 id="dialog-title">New ${login ? "password" : "key"}</h2>
    <input id="vault-new-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" ${login ? 'maxlength="256"' : `minlength="8" maxlength="${max}"`}
      required aria-label="New ${login ? "password" : title}">
    ${hint ? `<p id="vault-key-hint">${hint}</p>` : ""}
    <div class="actions"><button type="button" class="secondary" data-action="cancel">Cancel</button>
    <button class="primary">Save</button></div></form>`
  modal.showModal()
}

function removeDialog(id) {
  modal.innerHTML = `<h2 id="dialog-title">Remove this ${isLogin(id) ? "login" : "key"}?</h2>
    <p>Agents lose access to it.</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="danger" id="confirm">Remove</button></div>`
  $("#confirm").onclick = () => vaultCall("vault/" + id + "/remove", {}, "Removed")
  modal.showModal()
}

document.addEventListener("submit", event => {
  event.preventDefault()
  const form = event.target
  if (form.id === "wiz-key" && wiz) {
    const w = wiz
    const payload = { service: w.service, host: w.host, port: w.port, key: $("#vault-key").value, ...(w.cert ? { pin: w.cert.sha256 } : {}) }
    // The key leaves the page once, in this request, and is not kept.
    $("#vault-key").value = ""
    w.error = wordBearer(adapterOf(w.service), payload.key) ? keyText(adapterOf(w.service)).hint : ""
    if (w.error) return render()
    return vaultCall("vault", payload, "", vaultErrors, item => {
      Object.assign(w, { step: "pick", item: item.id })
      advance()
      render()
    })
  }
  if (form.id === "wiz-login" && wiz) {
    const w = wiz
    const read = id => $("#" + id)?.value.trim() ?? ""
    const item = data.vault?.items.find(i => i.id === w.item)
    // The password is read once, for this request. The rest stays in the form if Pirlo refuses something.
    const password = $("#login-password")?.value
    if ($("#login-password")) $("#login-password").value = ""
    w.form = { start: webAddress(read("login-start")), signin: webAddress(read("login-signin")), user: read("login-user"),
      title: read("login-title"), hosts: read("login-hosts") }
    w.error = ""
    const { start, signin, user, title } = w.form
    const web = { start, user, ...(signin ? { signin } : {}), ...(title ? { title } : {}) }
    if (!item) return vaultCall("logins", { web, password }, "", loginErrors, added => {
      Object.assign(w, { step: "test", item: added.id })
      advance()
      render()
    })
    // The password goes where the owner allowed it before, unless the sign-in page moved to another website.
    const host = url => { try { return new URL(url).host } catch { return "" } }
    const moved = host(signin || start) !== host(item.web.signin)
    web.hosts = w.form.hosts.split(/[\s,]+/).filter(Boolean).map(h => h.replace(/^https:\/\//i, "").replace(/\/.*$/, "").toLowerCase())
    if (!moved) web.passwordHosts = item.web.passwordHosts
    w.stale = item.revision
    return vaultCall("vault/" + item.id + "/login", { web }, "", loginErrors, () => {
      Object.assign(w, { step: "test" })
      advance()
      render()
    })
  }
  if (form.id === "login-allow" && wiz) {
    const hosts = [...form.querySelectorAll("input:checked")].map(i => i.value)
    return hosts.length ? allowWebsites(hosts) : message("Tick the websites to add.")
  }
  if (form.id === "wiz-address" && wiz) return chooseDevice($("#wiz-host").value.trim(), "")
  if (form.id === "wiz-value" && wiz) {
    wiz.values[wiz.field] = $("#wiz-input").value.trim()
    advance()
    return render()
  }
  if (form.id === "rule-edit") {
    const mode = form.querySelector("[name=rule-mode]:checked")?.value
    if (!mode) return
    const { agent, resource, operation, revision } = form.dataset
    const payload = { agent, resource, operation, mode, revision,
      ...(mode === "ask" || mode === "auto" ? { seconds: Number($("#rule-seconds").value) } : {}),
      ...(mode === "auto" ? { hours: Number($("#rule-hours").value) } : {}) }
    const done = { never: "Set to Never", auto: "Set to Automatic", ask: "Set to Ask", undecided: "Decided when it asks" }[mode]
    return vaultCall("rules", payload, done, policyErrors)
  }
  if (form.id === "import-form") return
  if (form.id === "import-select") {
    captureImport()
    const selection = importSelection(importState)
    return vaultCall("catalog/openapi/review", selection, "", catalogErrors, review => {
      if (review.refused) return message(refusals[review.refused] ?? "Pirlo refused these choices.")
      importState.review = review
      importState.selection = selection
      quiet()
      render()
      window.scrollTo(0, 0)
    })
  }
  if (form.id === "import-confirm") {
    if (!$("#import-ok").checked || !importState?.review) return
    const { selection, review } = importState
    return vaultCall("catalog/openapi/register", { selection, revision: review.revision, confirm: true },
      "", catalogErrors, done => {
        importState = undefined
        wiz = { step: "device", service: done.registered, values: {} }
        findDevices()
        location.hash = "vault"
        render()
      })
  }
  if (form.id === "vault-rotate") {
    const payload = { key: $("#vault-new-key").value }
    $("#vault-new-key").value = ""
    if (wordBearer(adapterOf(data.vault.items.find(i => i.id === form.dataset.item)?.service), payload.key))
      return $("#vault-key-hint").classList.add("warn")
    const saved = isLogin(form.dataset.item) ? "Password saved" : "Key saved"
    return vaultCall("vault/" + form.dataset.item + "/rotate", payload, saved, vaultErrors, () => {
      // A new key is a new revision: the flow reads the list or checks again on its own.
      if (wiz) wiz.error = ""
      advance()
      render()
      message(saved)
    })
  }
  if (serve) {
    key = "serve"
    return sync(true)
  }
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
  if (action === "pair") return vaultCall("pairings", {}, "", policyErrors, pairingDialog)
  if (action?.startsWith("alerts-")) return alertsAction(action)
  if (action === "rule") return ruleDialog(btn.dataset.agent, btn.dataset.resource, btn.dataset.operation)
  if (action === "unpair") return confirmDialog("Unpair this gateway?",
    "Its agents lose their rules and access.", "Unpair",
    () => vaultCall("gateways/" + btn.dataset.gateway + "/revoke", {}, "Gateway unpaired", policyErrors))
  if (action === "agent-remove") return confirmDialog("Remove this agent?",
    "It loses its rules and access.", "Remove",
    () => vaultCall("agents/" + btn.dataset.agent + "/remove", {}, "Agent removed", policyErrors))
  if (action === "vault-add") return startWizard()
  if (action === "login-add") return startLogin()
  if (action?.startsWith("login-")) {
    const item = data.vault?.items.find(i => i.id === (btn.dataset.item ?? wiz?.item))
    if (!item?.web) return
    if (action === "login-edit") return startLogin(item)
    if (action === "login-review") return reviewLogin(item)
    if (action === "login-password-host") return allowWebsites([item.test.host], [item.test.host])
    if (action === "login-next") {
      wiz.seen = true
      advance()
      return render()
    }
  }
  if (action === "vault-finish") return startWizard(data.vault.items.find(i => i.id === btn.dataset.item))
  if (action === "vault-check") return checkCertificate(data.vault.items.find(i => i.id === btn.dataset.item))
  if (action?.startsWith("wiz-") && wiz) return wizardTap(action, btn)
  if (action === "native-add") {
    const native = data.catalog?.natives.find(n => n.entry === btn.dataset.entry)
    return native && nativeDialog(native)
  }
  if (action === "import-cancel") {
    importState = undefined
    return render()
  }
  if (action === "import-back") {
    importState.review = undefined
    return render()
  }
  if (action === "catalog-remove") return confirmDialog("Remove this service?",
    "It leaves the Vault. Add it again from the catalog to use it.", "Remove",
    () => vaultCall("catalog/" + btn.dataset.id + "/remove", {}, "Service removed", catalogErrors))
  if (action === "vault-test") return vaultCall("vault/" + btn.dataset.item + "/test", {}, "Test started")
  if (action === "vault-rotate") return rotateDialog(btn.dataset.item)
  if (action === "vault-remove") return removeDialog(btn.dataset.item)
  const grant = data.grants.find(g => g.id === btn.dataset.id)
  if (!grant) return
  if (action === "revoke") confirmRevoke(grant)
  if (action === "approve" || action === "deny" || action === "never") decide(action, grant)
})
window.addEventListener("hashchange", () => {
  // The device's notification setting may have changed elsewhere: check again on the Agents page.
  if (!busy) alerts = undefined
  modal.close()
  if (data) render()
  window.scrollTo(0,0)
  main.focus({preventScroll:true})
})
window.addEventListener("pagehide", () => { if (!preview) lock() })
if (preview || serve) {
  if (serve) {
    $("#lock").title = "Hide console"
    $("#lock").setAttribute("aria-label", "Hide console")
  }
  key = serve ? "serve" : "preview"
  sync(true)
} else lock()
setInterval(tick,1000)
setInterval(() => { if (!document.hidden && !busy && data) sync() },5000)
setInterval(() => { if (!document.hidden && !busy && data && (["drop", "pick", "test"].includes(wiz?.step)
  || data.vault?.items.some(i => ["test", "choices"].includes(i.busy))
  || data.grants?.some(g => ["approved", "provisioning", "closing"].includes(g.state)))) sync() },1500)
document.addEventListener("visibilitychange", () => {
  if (document.hidden) return
  if (!busy) alerts = undefined
  if (data) sync(true)
})
