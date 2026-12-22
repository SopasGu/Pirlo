"use strict"
// The desktop key page: it shows which device the phone is adding and sends one key, once.
// It can read nothing else and change nothing else.
const $ = id => document.getElementById(id)
let waiting = null, sent = false

async function call(payload) {
  const response = await fetch("/v1/drop", { method: payload ? "POST" : "GET", cache: "no-store", redirect: "error",
    headers: { "X-Pirlo-Console": "1", "Content-Type": "application/json" },
    body: payload && JSON.stringify(payload), signal: AbortSignal.timeout(20000) })
  if (!response.ok) throw new Error(String(response.status))
  return response.json()
}

function show() {
  const ready = !!waiting && !sent
  $("key").disabled = $("send").disabled = !ready
  $("key").hidden = $("send").hidden = !ready
  $("hint").hidden = !ready || waiting.scheme !== "bearer"
  if (sent) return
  if (!waiting) {
    $("for").textContent = "Waiting for your phone…"
    return
  }
  const left = Math.max(0, Math.ceil((waiting.expires - Date.now()) / 1000))
  $("key").maxLength = waiting.keyLimit
  $("for").textContent = `${waiting.title} · ${waiting.host} · ${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`
  if (document.activeElement !== $("key")) $("key").focus()
}

async function poll() {
  if (sent) return
  try {
    waiting = (await call()).waiting
    if (waiting || $("error").textContent === "Pirlo is unreachable.") $("error").textContent = ""
  } catch {
    waiting = null
    $("error").textContent = "Pirlo is unreachable."
  }
  show()
}

$("drop").addEventListener("submit", async event => {
  event.preventDefault()
  const key = $("key").value
  $("key").value = ""
  if (!waiting || !key) return
  if (waiting.scheme === "bearer" && /^\s*bearer\s/i.test(key)) {
    $("hint").classList.add("warn")
    return
  }
  sent = true
  show()
  $("for").textContent = "Saving…"
  try {
    await call({ key })
    $("for").textContent = "Saved. Continue on your phone."
  } catch (error) {
    sent = false
    $("error").textContent = error.message === "410" ? "Expired. Start again on your phone." : "Not saved. Try again from your phone."
    waiting = null
    show()
  }
})

poll()
setInterval(poll, 2000)
setInterval(show, 1000)
