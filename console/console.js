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
}
const titles = { approvals: "Approvals", vault: "Vault", agents: "Agents", active: "Active access", activity: "Activity",
  catalog: "Add a service" }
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
// The Vault adapter the add form is for, and whether the owner opened the form beside existing items.
let vaultService, vaultAdding = false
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
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

function lock(error = "") {
  generation++
  key = ""
  data = undefined
  lastSuccess = 0
  busy = false
  importState = undefined
  modal.close()
  modal.innerHTML = ""
  $("#lock").hidden = $("#back").hidden = $("#footer").hidden = $("#notice").hidden = true
  if (serve) {
    document.title = "Pirlo"
    main.innerHTML = `<form class="panel signin"><h1>${error ? "Access unavailable" : "Console hidden"}</h1>
      <p>${error ? escapeText(error) : "Pirlo will check your identity when you reopen."}</p>
      <button class="primary">${error ? "Try again" : "Show console"}</button></form>`
    return
  }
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

async function sync(force = false, afterDecision = false) {
  if (!key || (busy && !afterDecision)) return
  const current = ++generation
  try {
    const { now, ...fresh } = await api("console")
    if (current !== generation) return
    offset = now - Date.now()
    lastSuccess = Date.now()
    const changed = JSON.stringify(data) !== JSON.stringify(fresh)
    data = fresh
    // Do not wipe a vault form the owner is filling in. A forced refresh after submitting still renders.
    const editing = [...document.querySelectorAll("#vault-add input")].some(i => i.value)
      || (route()[0] === "catalog" && !!importState)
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
  return `<div class="panel empty"><span class="glyph">${icon(view)}</span><h2>${title}</h2><p>${details}</p></div>`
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
function scopeView(g) {
  try {
    const s = g.scope
    const policies = Object.entries(s.policy.network_policies)
    if (policies.length !== 1) return
    const [provider, rules] = policies[0]
    if (!Array.isArray(rules.endpoints) || rules.endpoints.length !== 1) return
    const [endpoint] = rules.endpoints
    const routes = endpoint.rules.map(r => r.allow)
    const text = [s.service, s.title, s.description, s.output, endpoint.host, provider,
      ...routes.flatMap(r => [r.method, r.path])]
    if (!routes.length || !text.every(v => typeof v === "string" && v) || !Number.isInteger(endpoint.port)
        || endpoint.credential_binding?.provider !== provider) return
    return { provider, host: endpoint.host, port: endpoint.port, routes,
      writes: routes.some(r => r.method !== "GET" && r.method !== "HEAD") }
  } catch {}
}
const scopeTitle = g => scopeView(g) ? g.scope.title : "Scope unavailable"
const unreadable = "Pirlo cannot show this scope. Approval is disabled."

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
    ${requested ? `<p>Time starts at approval. Access may continue during a controller outage.</p>`
      : `<p>${escapeText(g.scope.description)}</p>`}
    <dl>
    <dt>Service</dt><dd>${escapeText(g.scope.service)}</dd>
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
    <dt>Routes</dt><dd>${view.routes.map(r => `<code>${escapeText(r.method)} ${escapeText(r.path)}</code>`).join("<br>")}</dd>
    <dt>Grant</dt><dd>${g.id}</dd><dt>Revision</dt><dd>${escapeText(g.revision)}</dd>
    </dl></details></details>`
}

function requestCard(g) {
  const view = scopeView(g)
  const duplicate = data.grants.some(other => other.id !== g.id && other.state === "requested"
    && other.asserted.agent === g.asserted.agent && requester(other) === requester(g))
  return `<article id="grant-${g.id}" class="panel request">
    <div class="identity"><span class="glyph">${icon(view?.writes ? "write" : "status")}</span>
      <div><h2>${escapeText(roleName(g.asserted.agent))}</h2>
      <small>${requester(g)}${duplicate ? " · #" + g.id.slice(-6) : ""}</small></div>
    </div>
    ${view ? `<p class="operation">${escapeText(g.scope.description)}</p>
    <div class="terms">
      <span class="duration">${icon("clock")}<span>${duration(g.requestedSeconds)}</span></span>
      ${scopeInfo(g, view)}
    </div>` : `<p class="warn">${unreadable}</p>`}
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
  const warning = g.state === "cleanup_unconfirmed" ? "Pirlo could not verify removal. Access may still work. Cleanup will retry."
    : g.state === "closing" ? "Waiting for OpenShell to confirm removal." : ""
  return `<article id="grant-${g.id}" class="panel">
    <div class="meta">${pill(g.state)}
    ${running ? `<span>Scheduled close in <strong data-until="${g.deadline}"></strong></span>` : ""}</div>
    <h2>${escapeText(roleName(g.asserted.agent))}</h2>
    <p>${view ? escapeText(g.scope.service) + " · " + escapeText(g.scope.title) : "Pirlo cannot show this scope."}</p>
    <small>${requester(g)} · #${g.id.slice(-6)}${g.policy?.mode === "auto" ? " · approved by an Automatic rule" : ""}</small>
    ${warning ? `<p class="warn">${warning}</p>` : ""}
    ${!running && !warning && g.reason ? `<p>${labels[g.state]} · ${escapeText(g.reason.replaceAll("_", " "))}</p>` : ""}
    ${running ? `<p>Scheduled to close at ${time(g.deadline)}. Cleanup can take longer.</p>` : ""}
    ${view ? scopeInfo(g, view) : ""}
    ${running ? `<div class="actions"><button class="danger" data-action="revoke" data-id="${g.id}">Revoke access</button></div>` : ""}
  </article>`
}

const outcomes = {
  ok: "Passed", key_rejected: "Key rejected", denied: "Denied by policy", upstream_error: "Service error",
  unreachable: "Unreachable", tls: "Certificate not trusted", unexpected_status: "Unexpected reply",
  setup_failed: "Test could not run", cleanup_unconfirmed: "Test cleanup unconfirmed",
  changed_outside_pirlo: "Changed outside Pirlo", rotate_failed: "Rotation unconfirmed", remove_failed: "Removal unconfirmed",
  openshell_error: "OpenShell refused", pending: "In progress", cleanup_needed: "Key may still be in OpenShell",
  foreign_provider: "Provider replaced outside Pirlo",
}
const actions = { adding: "Adding", added: "Added", rotated: "Key rotated", removed: "Removed", tested: "Tested", blocked: "Blocked", add_failed: "Add failed" }

function vaultItem(v, item) {
  const adapter = v.adapters.find(a => a.service === item.service)
  const fields = Object.entries(adapter?.fields ?? {})
  const test = item.test ? `${outcomes[item.test.result] ?? "Unknown"} · ${stamp(item.test.at)}` : "Not tested yet"
  const working = item.busy && item.busy !== "cleanup"
  return `<article class="panel" id="vault-${item.id}"${working ? ' aria-busy="true"' : ""}><span class="eyebrow">OpenShell provider · ${escapeText(item.provider)}</span>
    <h2>${escapeText(adapter?.title ?? item.service)}</h2>
    ${item.mismatch ? `<p class="warn">OpenShell no longer matches what Pirlo saved. New access is blocked. Rotate the key or remove it. If Pirlo refuses the rotation, remove the item and add the key again.</p>` : ""}
    ${item.busy === "cleanup" ? `<p class="warn">A test sandbox is still being removed. Changes wait until it is gone.</p>` : ""}
    <dl><dt>Destination</dt><dd>${escapeText(item.host)}:${item.port}</dd>
    ${fields.map(([name, f]) => `<dt>${escapeText(f.title)}</dt><dd>${escapeText(item.fields[name])}</dd>`).join("")}
    <dt>Key</dt><dd>Held by OpenShell · never shown</dd>
    <dt>Last test</dt><dd>${item.busy === "test" ? "Testing…" : escapeText(test)}</dd>
    <dt>Updated</dt><dd>${stamp(item.updated)}</dd></dl>
    <div class="actions"><button class="secondary" data-action="vault-test" data-item="${item.id}">Test</button>
    <button class="secondary" data-action="vault-rotate" data-item="${item.id}">Rotate key</button>
    <button class="danger" data-action="vault-remove" data-item="${item.id}">Remove</button></div></article>`
}

function vaultForm(v) {
  if (!v.adapters.some(a => a.service === vaultService)) vaultService = v.adapters[0].service
  const a = v.adapters.find(a => a.service === vaultService)
  // One form at a time, so its field ids stay unique. With several adapters the owner picks one first.
  const picker = v.adapters.length > 1 ? `<label for="vault-service">Service</label><select id="vault-service">${
    v.adapters.map(x => `<option value="${escapeText(x.service)}"${x.service === a.service ? " selected" : ""}>${escapeText(x.title)}</option>`).join("")}</select>` : ""
  const host = a.hosts === "private-ip"
    ? `<input id="vault-host" inputmode="decimal" autocomplete="off" spellcheck="false" placeholder="192.168.1.20" required>`
    : `<select id="vault-host">${a.hosts.map(h => `<option>${escapeText(h)}</option>`).join("")}</select>`
  return `<form class="panel vault-form" id="vault-add" data-service="${escapeText(a.service)}"><span class="eyebrow">Add to the vault</span><h2>${escapeText(a.title)}</h2>
    <p>The key goes straight to OpenShell. Pirlo keeps the destination and a test result, never the key.</p>
    ${picker}
    <label for="vault-host">${a.hosts === "private-ip" ? "Local address" : "Host"}</label>${host}
    <label for="vault-port">Port</label><select id="vault-port">${a.ports.map(p => `<option>${p}</option>`).join("")}</select>
    ${Object.entries(a.fields).map(([name, f]) => `<label for="vault-field-${name}">${escapeText(f.title)}</label>
      <input id="vault-field-${name}" data-field="${name}" ${f.format === "digits" ? 'inputmode="numeric"' : ""} minlength="${f.min}" maxlength="${f.max}"
        autocomplete="off" autocapitalize="none" spellcheck="false" required>`).join("")}
    <label for="vault-key">API key</label>
    <input id="vault-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="8" maxlength="512" required>
    <button class="primary">Save to OpenShell</button></form>`
}

function vault() {
  if (data.vault) {
    const v = data.vault
    const events = v.events.slice(-6).reverse().map(e => `<p class="line"><span><strong>${actions[e.action] ?? escapeText(e.action)}</strong>
      <small>${stamp(e.at)}${e.result !== "ok" ? " · " + escapeText(outcomes[e.result] ?? e.result) : ""}</small></span></p>`).join("")
    const form = !v.items.length || vaultAdding ? vaultForm(v)
      : `<button class="secondary" data-action="vault-another">Add another key</button>`
    // Each service's operations, with routes shown as templates until an item fills them.
    const operations = (data.services ?? []).filter(s => s.vault).map(s => Object.values(s.operations).map(item => `<article class="panel">
      <span class="eyebrow">${escapeText(s.title)}</span><h3>${escapeText(item.title)}</h3><p>${escapeText(item.description)}</p>
      <details><summary>Allowed routes</summary>${item.routes.map(r => `<p><code>${escapeText(r.method)} ${escapeText(r.path)}</code></p>`).join("")}</details>
      </article>`).join("")).join("")
    return `${v.items.map(item => vaultItem(v, item)).join("")}${form}${catalogLink()}${operations}
      ${events ? `<div class="panel"><span class="eyebrow">Vault history</span>${events}</div>` : ""}`
  }
  return `${catalogLink()}<article class="panel"><span class="eyebrow">OpenShell provider</span>
    <h2>${escapeText(data.service)}</h2><p>Managed by OpenShell</p>
    <p>The key stays with OpenShell. Each operation requires a separate owner decision.</p></article>
    ${Object.entries(data.operations).map(([op, item]) => `<article class="panel">
    <h3>${escapeText(item.title)}</h3><p>${escapeText(item.description)}</p>
    <details><summary>Allowed routes</summary>${item.routes.map(r => `<p><code>${escapeText(r.method)} ${escapeText(r.path)}</code></p>`).join("")}</details>
    </article>`).join("")}`
}

// Service catalog: native services that ship with Pirlo, and services imported from an OpenAPI
// description. Every label for an imported operation is Pirlo's own, built from its method and path.
// The description's prose is never sent to the console, so none of it can appear here.
function catalogLink() {
  if (!data.catalog || data.catalog.locked) return ""
  return `<a class="line panel" href="#catalog"><span><strong>Add a service</strong>
    <small>UniFi Protect, UniFi Network, or an API from its OpenAPI description</small></span>${icon("chevron")}</a>`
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
  auth_unsupported: "Needs authentication the trusted profile cannot supply",
  method_unsupported: "Pirlo does not grant this method.",
  operation_invalid: "Pirlo cannot read this operation.",
  parameters_invalid: "Pirlo cannot read its parameters.",
  id_collision: "Its name collides with another operation.",
}
const authText = {
  http_bearer: "a bearer token", http_basic: "basic auth", http_other: "HTTP auth", oauth2: "OAuth 2",
  openidconnect: "OpenID Connect", mutualtls: "mutual TLS", apikey_query: "a key in the query", apikey_cookie: "a key in a cookie",
  apikey_other_header: "a key in another header", combined: "several schemes at once", supported: "X-API-Key",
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
  const where = n.destination ? (n.destination.hosts === "private-ip" ? "a private address you enter" : n.destination.hosts.join(", "))
    + " · port " + n.destination.ports.join(", ") : ""
  const state = {
    available: `<div class="actions"><button class="primary" data-action="native-add" data-entry="${escapeText(n.entry)}">Add to Pirlo</button></div>`,
    registered: `<p>Added. Add its key in the Vault.</p>${n.update ? "<p>A newer version ships with Pirlo. Remove this service and add it again to use it.</p>" : ""}`,
    configured: "<p>Configured when Pirlo started.</p>",
    in_use: `<p class="warn">Another service already uses the name ${escapeText(n.id)}.</p>`,
  }[n.state] ?? ""
  return `<article class="panel" id="native-${escapeText(n.entry)}"><span class="eyebrow">Built into Pirlo · OpenShell profile ${escapeText(n.profile.id)}</span>
    <h2>${escapeText(n.title)}</h2>
    <p>${count(n.operations.length, "operation")} · ${where ? escapeText(where) + " · " : ""}key in the ${escapeText(n.profile.header)} header</p>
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
  return `<div class="panel"><p>Adding a service lets you store its key in the Vault. No agent gets access: every agent stays at Never until you set a rule.</p></div>
    ${c.natives.map(nativeCard).join("")}
    <form class="panel vault-form" id="import-form"><span class="eyebrow">Import an OpenAPI description</span><h2>Another API</h2>
      <p>Pirlo reads only paths, methods, parameters and the security scheme. It ignores every description and never follows links outside the file. Nothing is added until you review and confirm.</p>
      <label for="import-file">OpenAPI 3.0 or 3.1 file, JSON or YAML</label>
      <input id="import-file" type="file" accept=".json,.yaml,.yml,application/json,application/yaml,text/yaml">
      <p>Supported: a key sent whole in the ${escapeText(c.importProfile.header)} header, over HTTPS. OpenShell needs the profile ${escapeText(c.importProfile.id)} from ${mono(c.importProfile.file)}.</p>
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
      <p>${p.counts.importable} of ${count(p.counts.total, "operation")} can be imported. Pirlo wrote every label here from the method and path.</p>
      ${p.auth.supported ? "" : `<p class="warn">No security scheme sends a key in the ${escapeText(p.auth.header)} header, so only operations without authentication can be imported.</p>`}
    </div>
    <form class="panel vault-form" id="import-select">
      <label for="import-title">Name in Pirlo</label>
      <input id="import-title" maxlength="60" autocomplete="off" required value="${escapeText(s.title)}">
      <label for="import-base">Destination, https://</label>
      <input id="import-base" inputmode="url" autocomplete="off" autocapitalize="none" spellcheck="false" required value="${escapeText(s.base)}">
      <p>${servers ? "The description suggests " + servers + ". It is unverified: check that this is the service you mean." : "Enter the service's address."}
        ${remarks.length ? " It also " + escapeText(remarks.join("; ")) + "." : ""}</p>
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
    <dt>Key</dt><dd>Sent whole in ${escapeText(r.header)}, held by OpenShell</dd>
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
        <span>I checked this destination and these exact routes. No agent gets access until I set a rule.</span></label>
      <div class="actions"><button type="button" class="secondary" data-action="import-back">Back</button>
      <button class="primary">Add to Pirlo</button></div>
    </form></article>`
}

function catalog() {
  const c = data.catalog
  if (!c) return empty("vault", "Catalog unavailable", "This controller does not offer the service catalog.")
  if (c.locked) return empty("vault", "Catalog closed", "Legacy lab worker tokens tie this controller to the one service it started with.")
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
  return { spec: s.spec, title: s.title, base: s.base, operations: s.selected, test: s.test, fields, seconds: s.seconds }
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
    message(preview.counts.importable ? "Read by Pirlo. Choose what agents may request." : "Pirlo found nothing it can import.")
  })
}

function nativeDialog(n) {
  modal.innerHTML = `<h2 id="dialog-title">Add ${escapeText(n.title)}?</h2>
    <p>Pirlo adds it to the Vault with ${count(n.operations.length, "operation")}. No agent gets access: every agent stays at Never until you set a rule.</p>
    <p>The OpenShell gateway needs the profile ${escapeText(n.profile.id)} from ${mono(n.profile.file)}.</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="primary" id="confirm">Add</button></div>`
  $("#confirm").onclick = () => vaultCall("catalog/native", { entry: n.entry, revision: n.revision },
    n.title + " added. Add its key in the Vault.", catalogErrors)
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
  if (!rule) return "Never"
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
  switch (e.action) {
    case "pairing_created": return "Pairing code created"
    case "pairing_refused": return "A pairing code was refused"
    case "paired": return `Gateway ${d.name ?? ""} paired`
    case "gateway_revoked": return `Gateway ${e.gatewayName ?? ""} unpaired`
    case "agent_enrolled": return `${who} joined with no access`
    case "agent_removed": return `${who} removed`
    case "rule_set": return `${who}: ${what} set to ${mode[d.mode] ?? d.mode}`
    case "rule_cleared": return `${who}: ${what} set to Never`
    case "automatic_ended": return `${who}: Automatic ended for ${what}; now Ask every time`
    default: return e.action.replaceAll("_", " ")
  }
}

// Paired mode: gateways, their agents, and one row per resource × operation for each agent.
function pairedAgents() {
  const a = data.agents
  const gateways = a.gateways.filter(g => !g.revoked)
  const pairing = `<div class="panel"><span class="eyebrow">Pair a gateway</span>
    <p>Create a one-time code and set it as the Pirlo plugin's pairing code in OpenClaw. It expires in ${a.pairingSeconds / 60} minutes.</p>
    <div class="actions"><button class="primary" data-action="pair">Create pairing code</button></div></div>`
  const gatewayCards = gateways.map(g => `<article class="panel" id="gateway-${g.id}"><span class="eyebrow">Gateway</span>
    <h2>${escapeText(g.name)}</h2><p>Paired ${stamp(g.created)} · ${count(a.agents.filter(x => x.gateway === g.id).length, "agent")}</p>
    <div class="actions"><button class="danger" data-action="unpair" data-gateway="${g.id}">Unpair</button></div></article>`).join("")
  const cells = a.resources.flatMap(r => Object.entries(r.operations).map(([op, o]) => ({ r, op, o })))
  const agentCards = a.agents.map(agent => {
    const gateway = a.gateways.find(g => g.id === agent.gateway)
    const rows = cells.map(({ r, op, o }) => {
      const rule = a.rules.find(x => x.agent === agent.id && x.resource === r.resource && x.operation === op)
      return `<button class="line rule" data-action="rule" data-agent="${agent.id}" data-resource="${escapeText(r.resource)}" data-operation="${escapeText(op)}">
        <span><strong>${escapeText(o.title)}</strong><small>${escapeText(r.title)} · ${escapeText(r.label)}</small></span>
        <span class="mode ${rule ? rule.mode : "never"}">${escapeText(ruleText(rule))}</span></button>`
    }).join("")
    return `<article class="panel agent" id="agent-${agent.id}"><span class="eyebrow">${escapeText(gateway?.name ?? "Gateway")}</span>
      <h2>${escapeText(agent.name)}</h2>
      ${rows || "<p>Add a key in the Vault to give agents something to request.</p>"}
      <div class="actions"><button class="secondary" data-action="agent-remove" data-agent="${agent.id}">Remove agent</button></div></article>`
  }).join("")
  const audit = a.audit.slice(-8).reverse().map(e => `<p class="line"><span><strong>${escapeText(auditText(e))}</strong>
    <small>${stamp(e.at)} · ${escapeText(e.actor)}</small></span></p>`).join("")
  return `${pairing}${gatewayCards}${agentCards || (gateways.length ? empty("agents", "No agents reported",
    "The gateway reports its configured agents when it starts.") : "")}
    ${audit ? `<div class="panel"><span class="eyebrow">Policy history</span>${audit}</div>` : ""}`
}

function pairingDialog(p) {
  modal.innerHTML = `<h2 id="dialog-title">Pairing code</h2>
    <p class="code" id="pairing-code">${escapeText(p.code)}</p>
    <p>Set it as the Pirlo plugin's <code>pairingCode</code> and restart the gateway. It works once. Expires in <strong data-until="${p.expires}"></strong>.</p>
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
  const mode = rule?.mode ?? "never"
  const lengths = [...new Set([30, 60, 120, 300, 600, 1800, 3600].filter(s => s < o.maxSeconds).concat(o.maxSeconds))]
  const current = rule?.seconds ?? Math.min(120, o.maxSeconds)
  const choice = (value, title, detail) => `<label class="choice"><input type="radio" name="rule-mode" value="${value}"
    ${mode === value ? "checked" : ""}><span><strong>${title}</strong><small>${detail}</small></span></label>`
  modal.innerHTML = `<form id="rule-edit" data-agent="${agentId}" data-resource="${escapeText(resource)}"
      data-operation="${escapeText(operation)}" data-revision="${escapeText(rule?.revision ?? "")}">
    <h2 id="dialog-title">${escapeText(agent.name)} · ${escapeText(o.title)}</h2>
    <p>${escapeText(r.title)} · ${escapeText(r.label)}</p>
    <fieldset><legend>Access</legend>
      ${choice("never", "Never", "Requests are refused.")}
      ${choice("ask", "Ask every time", "You approve or deny each request.")}
      ${choice("auto", "Automatic", "Starts without asking, until the time you choose.")}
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
  show("rule-seconds", mode !== "never")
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
    grant: () => single ? grantCard(single) : empty("activity", "Grant unavailable", "Check the request link."),
    approvals: () => requests.map(grantCard).join("") || empty("approvals", "All caught up", "New access requests will appear here."),
    active: () => live.map(grantCard).join("") || empty("active", "No open grants", "Approved access will appear here until cleanup is confirmed."),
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
  if (event.target.id === "vault-service") {
    vaultService = event.target.value
    return render()
  }
  if (event.target.id === "import-file") return readImport(event.target)
  // A different set of operations can need different fields: show their formats.
  if (event.target.closest("#import-select")) {
    captureImport()
    if (event.target.dataset.key) render()
    return
  }
  if (event.target.matches("select")) updateDuration(event.target)
})

function confirmRevoke(g) {
  modal.innerHTML = `<h2 id="dialog-title">Revoke access?</h2>
    <p>${escapeText(roleName(g.asserted.agent))} · ${escapeText(scopeTitle(g))} · #${g.id.slice(-6)}</p>
    <p>Pirlo will start cleanup immediately. Access may persist until removal is confirmed.</p>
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
  const payload = revoke ? {} : { revision: g.revision, decision: action }
  if (action === "approve") {
    const select = document.getElementById("duration-" + g.id)
    payload.seconds = select ? Number(select.value) : g.requestedSeconds
  }
  const card = document.getElementById("grant-" + g.id)
  card?.setAttribute("aria-busy", "true")
  try {
    await api("grants/" + g.id + (revoke ? "/revoke" : "/decision"), payload)
    if (current === generation) message(revoke ? "Cleanup requested" :
      roleName(g.asserted.agent) + (action === "approve" ? " approved" : " denied"))
  } catch (error) {
    if (current === generation) message(error.message === "409" ? "Request changed or expired. Check its current state." : "Could not confirm the change. Check its current state.")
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
  "400": "Check the address, fields and key.",
  "404": "That vault item no longer exists.",
  "409": "Close active access to this key, and wait for its task to finish, first.",
  "502": "OpenShell did not confirm the change. Check the vault.",
}

const policyErrors = {
  "400": "Check the choices and try again.",
  "404": "That agent, gateway or resource no longer exists.",
  "409": "This changed since you opened it. Check it and try again.",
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
    outcome = errors[error.message] ?? "Could not confirm the change. Check its current state."
  } finally {
    // Report only once the view is current and taps work again: a tap while busy is ignored.
    if (current === generation) {
      await sync(true, true)
      if (result && then) then(result)
      else message(outcome)
    } else busy = false
  }
}

function rotateDialog(id) {
  modal.innerHTML = `<form id="vault-rotate" data-item="${id}"><h2 id="dialog-title">Rotate key</h2>
    <p>Pirlo replaces the key in OpenShell. Pending requests close and need a fresh approval.</p>
    <input id="vault-new-key" type="password" autocomplete="off" autocapitalize="none" spellcheck="false" minlength="8" maxlength="512" required aria-label="New API key">
    <div class="actions"><button type="button" class="secondary" data-action="cancel">Cancel</button>
    <button class="primary">Rotate</button></div></form>`
  modal.showModal()
}

function removeDialog(id) {
  modal.innerHTML = `<h2 id="dialog-title">Remove this key?</h2>
    <p>OpenShell deletes the key. Agents cannot request this service until you add a key again.</p>
    <div class="actions"><button class="secondary" data-action="cancel" autofocus>Cancel</button>
    <button class="danger" id="confirm">Remove</button></div>`
  $("#confirm").onclick = () => vaultCall("vault/" + id + "/remove", {}, "Key removed from OpenShell")
  modal.showModal()
}

document.addEventListener("submit", event => {
  event.preventDefault()
  const form = event.target
  if (form.id === "vault-add") {
    const host = $("#vault-host").value.trim()
    const fields = Object.fromEntries([...form.querySelectorAll("[data-field]")].map(i => [i.dataset.field, i.value.trim()]))
    const payload = { service: form.dataset.service, host, port: Number($("#vault-port").value), fields, key: $("#vault-key").value }
    // The key leaves the page once, in this request, and is not kept.
    $("#vault-key").value = ""
    vaultAdding = false
    return vaultCall("vault", payload, "Saved to OpenShell. Run a test to confirm it works.")
  }
  if (form.id === "rule-edit") {
    const mode = form.querySelector("[name=rule-mode]:checked")?.value
    if (!mode) return
    const { agent, resource, operation, revision } = form.dataset
    const payload = { agent, resource, operation, mode, revision,
      ...(mode !== "never" ? { seconds: Number($("#rule-seconds").value) } : {}),
      ...(mode === "auto" ? { hours: Number($("#rule-hours").value) } : {}) }
    const done = mode === "never" ? "Access removed" : mode === "auto" ? "Automatic access saved" : "Saved. Pirlo will ask you each time."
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
        vaultService = done.registered
        vaultAdding = true
        location.hash = "vault"
        message(done.title + " added. Add its key below.")
      })
  }
  if (form.id === "vault-rotate") {
    const payload = { key: $("#vault-new-key").value }
    $("#vault-new-key").value = ""
    return vaultCall("vault/" + form.dataset.item + "/rotate", payload, "Key rotated in OpenShell")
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
  if (action === "rule") return ruleDialog(btn.dataset.agent, btn.dataset.resource, btn.dataset.operation)
  if (action === "unpair") return confirmDialog("Unpair this gateway?",
    "Its token stops working, and every agent behind it loses its rules and open access.", "Unpair",
    () => vaultCall("gateways/" + btn.dataset.gateway + "/revoke", {}, "Gateway unpaired", policyErrors))
  if (action === "agent-remove") return confirmDialog("Remove this agent?",
    "It loses its rules and open access. If the gateway reports it again, it starts with no access.", "Remove",
    () => vaultCall("agents/" + btn.dataset.agent + "/remove", {}, "Agent removed", policyErrors))
  if (action === "vault-another") {
    vaultAdding = true
    return render()
  }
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
  if (action === "approve" || action === "deny") decide(action, grant)
})
window.addEventListener("hashchange", () => {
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
document.addEventListener("visibilitychange", () => { if (!document.hidden && data) sync(true) })
