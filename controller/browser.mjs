// Runs inside a website login's OpenShell sandbox, in Chromium. Two jobs:
//
//   signin  Pirlo's own program. It runs before any agent code exists in the sandbox. It types a
//           placeholder where the password goes; OpenShell swaps in the real password as the form
//           leaves the sandbox. Pirlo then detaches the password and changes the policy.
//   run     The agent's own JavaScript, with a signed-in `page`. No password is attached by then.
//
// OpenShell is the boundary: which hosts, methods and credentials work is decided outside this
// sandbox. In `run`, this wrapper only bounds and tidies the output, because the agent's code runs in
// the same process and can bypass it; the controller checks the result.
import { createRequire } from "node:module"
import { createHash, X509Certificate } from "node:crypto"
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, fstatSync, constants } from "node:fs"
import { join } from "node:path"
import { formatWithOptions } from "node:util"

const [job, rawSettings, code = ""] = process.argv.slice(1).filter(a => a !== "--")
const settings = JSON.parse(rawSettings)
const HOME = "/tmp/pirlo-browser"
const STATE = HOME + "/state.json"
const write = process.stdout.write.bind(process.stdout)
process.env.HOME = "/tmp"
// OpenShell does not pass on the image's own environment, so say where its browser is.
process.env.PLAYWRIGHT_BROWSERS_PATH = "/ms-playwright"
mkdirSync(HOME, { recursive: true, mode: 0o700 })
const require = createRequire("/app/")
const { chromium } = require("playwright")
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

// OpenShell ends TLS with its own CA, made for this sandbox, and checks the real site's certificate
// itself. Chromium does not read that CA from the environment, so it is trusted here by its key only:
// any other certificate still fails.
function trusted() {
  const keys = new Set()
  for (const name of ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
    let text = ""
    try { text = readFileSync(process.env[name], "utf8") } catch {}
    for (const pem of text.match(/-----BEGIN CERTIFICATE-----[^-]+-----END CERTIFICATE-----/g) ?? []) {
      const cert = new X509Certificate(pem)
      if (!/openshell/i.test(cert.subject)) continue
      keys.add(createHash("sha256").update(cert.publicKey.export({ type: "spki", format: "der" })).digest("base64"))
    }
  }
  return [...keys]
}

async function launch() {
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy
  const pins = trusted()
  return chromium.launch({
    channel: "chromium", headless: true, ...(proxy ? { proxy: { server: proxy } } : {}),
    // Chromium's own sandbox needs user namespaces, and its zygote starts page processes in a way
    // OpenShell does not allow, so pages crash with it. OpenShell is the sandbox.
    args: ["--no-sandbox", "--no-zygote", "--disable-dev-shm-usage", "--disable-gpu",
      "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-first-run",
      ...(pins.length ? ["--ignore-certificate-errors-spki-list=" + pins.join(",")] : [])],
  })
}

const hostOf = url => {
  try { return new URL(url).host } catch { return "" }
}
const allowed = new Set(settings.hosts)

// Hosts a page asked for that are not part of this login. OpenShell refuses them anyway; stopping them
// here keeps pages from waiting, and lets Pirlo tell the owner which hosts the site needs. `onRequest`
// sees every request first, those to other hosts too, and says whether it dealt with it.
function fence(context, refused, onRequest) {
  return context.route("**/*", async route => {
    const request = route.request()
    const url = request.url()
    if (!/^https?:/.test(url)) return route.continue()
    if (await onRequest?.(route, request)) return
    if (!allowed.has(hostOf(url))) {
      if (url.startsWith("https:")) refused.add(hostOf(url))
      return route.abort("blockedbyclient")
    }
    return route.continue()
  })
}

const USER = ["input[autocomplete~=username]", "input[type=email]", "input[name*=user i]", "input[name*=email i]",
  "input[name*=login i]", "input[id*=user i]", "input[id*=email i]", "input[id*=login i]", "input[type=text]", "input:not([type])"]
const CODE = ["input[autocomplete~=one-time-code]", "input[name*=otp i]", "input[name*=totp i]", "input[name*=mfa i]", "input[name*=2fa i]",
  "input[id*=otp i]", "input[name*=verification i]"]

async function visible(page, selectors) {
  for (const selector of selectors) {
    const found = page.locator(selector + ":visible").first()
    if (await found.count().catch(() => 0)) return found
  }
}
const passwordField = page => visible(page, ["input[type=password]"])

async function until(seconds, check) {
  const end = Date.now() + seconds * 1000
  for (;;) {
    const found = await check()
    if (found || Date.now() > end) return found
    await wait(200)
  }
}

async function signin() {
  const reference = process.env[settings.variable]
  const escaped = process.env[settings.escaped]
  if (!reference || !escaped) return { result: "setup_failed" }
  const browser = await launch()
  const refused = new Set()
  // What happened to the request that carried the password.
  const sent = { count: 0, status: 0, stopped: "", host: "" }
  const carries = text => text.includes(reference) || text.includes(encodeURIComponent(reference))
  try {
    const context = await browser.newContext()
    await fence(context, refused, async (route, request) => {
      const body = request.postData() ?? ""
      const inAddress = carries(request.url())
      if (!inAddress && !carries(body)) return false
      const type = (request.headers()["content-type"] ?? "").split(";")[0].trim().toLowerCase()
      const json = type === "application/json" || type.endsWith("+json") || (type.startsWith("text/plain") && /^\s*[{[]/.test(body))
      const host = hostOf(request.url())
      if (!settings.passwordHosts.includes(host)) Object.assign(sent, { stopped: "password_elsewhere", host })
      // Never in an address: it would stay in logs and history.
      else if (inAddress || (!json && type !== "application/x-www-form-urlencoded")) sent.stopped = "unsupported_form"
      if (sent.stopped) {
        await route.abort("blockedbyclient")
        return true
      }
      sent.count++
      // OpenShell puts the password into a JSON body as it is, so JSON gets the copy escaped for JSON.
      await route.continue(json ? { postData: body.replaceAll(reference, escaped) } : {})
      return true
    })
    context.on("response", response => {
      const body = response.request().postData() ?? ""
      if (carries(body) || body.includes(escaped)) sent.status = response.status()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(8000)
    const done = result => ({ result, refused: [...refused].slice(0, 20), ...(sent.host ? { host: sent.host } : {}) })
    try {
      const first = await page.goto(settings.signin, { waitUntil: "domcontentloaded", timeout: 20_000 })
      if (first && first.status() >= 500) return done("upstream_error")
    } catch (error) {
      if (refused.size && !allowed.has(hostOf(page.url()))) return done("elsewhere")
      return done(/ERR_CERT|ERR_SSL/.test(String(error)) ? "tls" : "unreachable")
    }
    // The form may be drawn by script, and may ask for the name first and the password after it.
    let user
    const ready = await until(12, async () => {
      user = await visible(page, USER)
      return await passwordField(page) || user
    })
    if (!ready) return done("no_form")
    let password = await passwordField(page)
    if (user) await user.fill(settings.user)
    if (!password) {
      await user.press("Enter")
      password = await until(12, () => passwordField(page))
      if (!password) return done(await visible(page, CODE) ? "needs_code" : "no_form")
    }
    // The placeholder can be longer than the site's limit for a password. The real one has to fit it.
    await password.evaluate(field => ["maxlength", "minlength", "pattern"].forEach(name => field.removeAttribute(name)))
    await password.fill(reference)
    await password.press("Enter")
    // Some pages only submit from their button.
    if (!await until(3, async () => sent.count || sent.stopped || !await passwordField(page))) {
      const button = await visible(page, ["form:has(input[type=password]) button[type=submit]", "form:has(input[type=password]) input[type=submit]",
        "form:has(input[type=password]) button", "button[type=submit]"])
      await button?.click().catch(() => {})
    }
    const outcome = await until(15, async () => {
      if (sent.stopped) return sent.stopped
      if (!sent.count) return ""
      if (sent.status >= 500) return "upstream_error"
      if (await visible(page, CODE)) return "needs_code"
      if (sent.status >= 400) return "password_rejected"
      return sent.status && !await passwordField(page) ? "sent" : ""
    })
    if (outcome !== "sent") return done(outcome || (sent.count ? "password_rejected" : "unsupported_form"))
    // The reply may be the same form again, still loading when the old one went away.
    await page.waitForLoadState("load", { timeout: 8000 }).catch(() => {})
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {})
    if (await visible(page, CODE)) return done("needs_code")
    if (await passwordField(page)) return done("password_rejected")
    // Signed in means the start page opens without asking again.
    await page.goto(settings.start, { waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {})
    await page.waitForLoadState("networkidle", { timeout: 3000 }).catch(() => {})
    if (!allowed.has(hostOf(page.url()))) return done("elsewhere")
    if (await passwordField(page)) return done("not_signed_in")
    await context.storageState({ path: STATE, indexedDB: true })
    chmodSync(STATE, 0o600)
    return done("ok")
  } finally {
    await browser.close().catch(() => {})
  }
}

const LIMIT = 4000, FILE_COUNT = 5, FILE_BYTES = 3 * 1024 * 1024

// Keep the start and the end: what the code found, and how it ended.
function clip(text) {
  const all = [...text]
  if (all.length <= LIMIT) return text
  const head = LIMIT / 4, marker = `\n[… ${all.length - LIMIT} characters cut …]\n`
  return all.slice(0, head).join("") + marker + all.slice(all.length - (LIMIT - head - marker.length)).join("")
}

function collect(out) {
  const files = [], skipped = []
  let total = 0
  for (const entry of readdirSync(out, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : 1)) {
    if (!entry.isFile()) continue
    const file = openSync(join(out, entry.name), constants.O_RDONLY | constants.O_NOFOLLOW)
    try {
      const { size } = fstatSync(file)
      if (files.length === FILE_COUNT || total + size > FILE_BYTES) {
        skipped.push(entry.name)
        continue
      }
      const data = Buffer.alloc(size)
      const read = size ? readSync(file, data, 0, size, 0) : 0
      files.push({ name: entry.name, data: data.subarray(0, read).toString("base64") })
      total += size
    } finally {
      closeSync(file)
    }
  }
  return { files, skipped }
}

async function run() {
  const out = mkdtempSync("/tmp/pirlo-out-")
  process.env.PIRLO_OUT = out
  let output = "", exit = 0
  const say = (...parts) => { output += formatWithOptions({ colors: false, depth: 6 }, ...parts) + "\n" }
  for (const level of ["log", "info", "warn", "error", "debug"]) console[level] = say
  process.stdout.write = chunk => { output += String(chunk); return true }
  const browser = await launch()
  const refused = new Set(), denied = new Set()
  let context
  try {
    context = await browser.newContext({ storageState: STATE, viewport: { width: 1280, height: 900 } })
    await fence(context, refused)
    context.on("response", async response => {
      if (response.status() !== 403) return
      const text = await response.text().catch(() => "")
      if (text.includes("policy_denied")) denied.add(`${response.request().method()} ${new URL(response.url()).pathname.slice(0, 80)}`)
    })
    const page = await context.newPage()
    page.setDefaultTimeout(10_000)
    await page.goto(settings.start, { waitUntil: "domcontentloaded", timeout: 20_000 })
      .catch(error => say("The start page did not open:", String(error).split("\n")[0]))
    let timer
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`Stopped after ${settings.seconds} seconds.`)), settings.seconds * 1000) })
    const AsyncFunction = (async () => {}).constructor
    try {
      const value = await Promise.race([new AsyncFunction("page", "context", "browser", "require", "PIRLO_OUT", code)(page, context, browser, require, out), late])
      if (value !== undefined) say(value)
    } catch (error) {
      exit = 1
      say(error instanceof SyntaxError ? `${error}\nWrite plain statements: page is already open and signed in, and import lines do not work here.`
        : String(error?.stack ?? error).split("\n").filter(line => !line.includes("node:internal")).slice(0, 12).join("\n"))
    } finally {
      clearTimeout(timer)
    }
    // Sites renew their cookies as they are used, so the next run starts from the latest ones.
    await context.storageState({ path: STATE, indexedDB: true }).catch(() => {})
  } catch (error) {
    exit = 1
    say("The browser could not start:", String(error).split("\n")[0])
  }
  // A courtesy, not a control: the session cookies this browser holds stay out of the transcript.
  const cookies = await context?.cookies().catch(() => []) ?? []
  for (const { value } of cookies)
    if (value.length >= 8) output = output.replaceAll(value, "[session cookie]")
  await Promise.race([browser.close().catch(() => {}), wait(3000)])
  const { files, skipped } = collect(out)
  rmSync(out, { recursive: true, force: true })
  if (denied.size) output += `\n[OpenShell refused: ${[...denied].slice(0, 8).join(", ")}. This access does not include it.]`
  if (refused.size) output += `\n[Not part of this login, so not loaded: ${[...refused].slice(0, 8).join(", ")}]`
  if (skipped.length) output += `\n[Pirlo returns up to ${FILE_COUNT} files, ${FILE_BYTES / 1024 / 1024} MB in all. Not returned: ${skipped.slice(0, 10).join(", ")}]`
  return { exit, output: clip(output), truncated: [...output].length > LIMIT, files }
}

let result
try {
  result = job === "signin" ? await signin() : await run()
} catch {
  result = job === "signin" ? { result: "setup_failed" } : { exit: 1, output: "The browser stopped unexpectedly.", truncated: false, files: [] }
}
write(`\n${job === "signin" ? "PIRLO-SIGNIN" : "PIRLO-RESULT"} ${JSON.stringify(result)}\n`, () => process.exit(0))
