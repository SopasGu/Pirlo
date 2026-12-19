// Adding UniFi keys from the phone, end to end, against the real controller app with stand-ins for
// OpenShell, the LAN and Tailscale Serve (onboard-server.ts). One Protect key is pasted on the desktop
// key page; one Network key is typed on the phone after a wrong one. Screenshots go to artifacts/.
const { chromium } = require("playwright")
const { spawn } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const { mkdirSync } = require("node:fs")
const assert = require("node:assert/strict")

const PHONE = "http://127.0.0.1:18787", DESK = "http://127.0.0.1:18788", WORKER = "http://127.0.0.1:18786"
const client = randomBytes(32).toString("hex")
const PROTECT_KEY = "synthetic-" + randomBytes(12).toString("hex"), NETWORK_KEY = "synthetic-" + randomBytes(12).toString("hex")
const WRONG_KEY = "wrong-" + randomBytes(12).toString("hex")

async function call(base, path, body, headers = {}) {
  const response = await fetch(base + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", "x-pirlo-console": "1", origin: base, ...headers } })
  assert.equal(response.status, 200, path)
  return response.json()
}

async function run() {
  mkdirSync("artifacts", { recursive: true })
  const server = spawn(process.execPath, ["tests/console/onboard-server.ts"], { env: { ...process.env, ONBOARD_CLIENT: client },
    stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((resolve, reject) => {
    server.stdout.on("data", d => String(d).includes("ready") && resolve())
    server.on("exit", code => reject(new Error("stand-in exited " + code)))
  })
  const seen = [], errors = [], alerted = []
  server.stdout.on("data", d => { for (const line of String(d).split("\n")) if (line.startsWith("ALERT ")) alerted.push(JSON.parse(line.slice(6))) })
  let browser
  try {
    // CHROME_PATH: a local Chrome, when Playwright's own browser is not installed.
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
    // A paired gateway with two agents, as OpenClaw would report them.
    const { code } = await call(PHONE, "/v1/pairings", {})
    const { token } = await call(WORKER, "/v1/pair", { code, name: "home" }, { origin: "" })
    await call(WORKER, "/v1/agents", { agents: ["main", "phone"] }, { authorization: "Bearer " + token })

    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
    const desk = await browser.newPage({ viewport: { width: 1100, height: 700 } })
    for (const page of [phone, desk]) {
      page.setDefaultTimeout(15000)
      page.on("pageerror", e => errors.push(e.message))
      page.on("response", async r => { if (r.url().includes("/v1/")) seen.push(await r.text().catch(() => "")) })
    }
    let shot = 0
    const capture = async name => {
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll")
      await phone.screenshot({ path: `artifacts/onboard-${String(++shot).padStart(2, "0")}-${name}.png`, scale: "css" })
    }
    const tap = name => phone.getByRole("button", { name, exact: true }).tap()

    await phone.goto(PHONE + "/console/#vault")
    await phone.getByRole("button", { name: "Add a key" }).waitFor()
    await capture("empty-vault")

    // Protect, with the key pasted on the desktop.
    await tap("Add a key")
    await capture("service")
    await phone.getByRole("button", { name: /UniFi Protect/ }).tap()
    await phone.getByText("Looking for consoles…").waitFor()
    await phone.getByRole("button", { name: /Dream Machine Pro/ }).waitFor()
    await capture("console")
    await phone.getByRole("button", { name: /Dream Machine Pro/ }).tap()
    await phone.getByText("Trust this console?").waitFor()
    assert.match(await phone.locator(".wizard code").innerText(), /^0433 F1CE 4560 CDFB$/)
    await capture("trust")
    await tap("Trust")
    await phone.getByRole("button", { name: "Paste it on your PC instead" }).waitFor()
    await capture("key")
    await phone.getByRole("button", { name: "Paste it on your PC instead" }).tap()
    await phone.getByText("Paste the key on your PC").waitFor()
    await capture("paste-on-pc")

    await desk.goto(DESK + "/")
    await desk.getByText(/UniFi Protect · 192\.168\.1\.1/).waitFor()
    await desk.locator("#key").fill(PROTECT_KEY)
    await desk.getByRole("button", { name: "Send" }).click()
    await desk.getByText("Saved. Continue on your phone.").waitFor()
    await desk.screenshot({ path: "artifacts/onboard-desktop-key-page.png" })
    assert.equal(await desk.locator("#key").inputValue(), "")
    // Spent: nothing is waiting for a second key.
    await desk.reload()
    await desk.getByText("Waiting for your phone…").waitFor()

    // Protect asks nothing more at setup: the agent names a camera in each request.
    await phone.getByText("Who can ask for it?").waitFor()
    await capture("agents")
    await phone.getByRole("button", { name: "main", exact: true }).tap()
    await phone.getByRole("button", { name: /main\s*Can ask/ }).waitFor()
    await capture("agents-set")
    await tap("Done")
    await phone.locator(".item").filter({ hasText: "UniFi Protect" }).filter({ hasText: "Working" }).waitFor()

    // Network, typed on the phone: a wrong key first, then the right one.
    await tap("Add a key")
    await phone.getByRole("button", { name: /UniFi Network/ }).tap()
    await phone.getByRole("button", { name: /Dream Machine Pro/ }).tap()
    await tap("Trust")
    await phone.locator("#vault-key").fill(WRONG_KEY)
    await tap("Save")
    await phone.getByText("Key rejected").waitFor()
    await capture("key-rejected")
    await tap("New key")
    await phone.locator("#vault-new-key").fill(NETWORK_KEY)
    await phone.locator("dialog").getByRole("button", { name: "Save", exact: true }).tap()
    await phone.getByRole("button", { name: "Default" }).waitFor()
    assert.equal(await phone.locator(".wizard .warn").count(), 0, "no stale error after a new key")
    await capture("site")
    await phone.getByRole("button", { name: "Default" }).tap()
    // The check says what its sandbox is doing, step by step.
    await phone.locator(".wizard .waiting small").filter({ hasText: /^Step \d of 7$/ }).first().waitFor()
    await capture("check-step")
    // Optional: with first requests on, the owner can skip it and decide when an agent asks.
    await phone.getByText("Who can ask for it?").waitFor()
    await phone.getByText(/Optional\. Any agent can ask the first time/).waitFor()
    await tap("Skip")
    await phone.locator(".item").filter({ hasText: "Default · 192.168.1.1" }).filter({ hasText: "Working" }).waitFor()
    await capture("vault")

    // The agent can now ask to view cameras; moving one is decided the first time it asks.
    await phone.goto(PHONE + "/console/#agents")
    await phone.locator("#agents-main, .agent").first().waitFor()
    await capture("rules")
    const main = phone.locator(".agent").filter({ has: phone.getByRole("heading", { name: "main" }) })
    assert.match(await main.innerText(), /View cameras[\s\S]*Ask every time/)
    assert.match(await main.innerText(), /Move a camera[\s\S]*Asks the first time/)
    assert.ok(await phone.locator("#first-ask input").isChecked(), "first requests are on by default")

    // The agent names a camera from the console's own list; the owner sees it by name before deciding.
    const gateway = { authorization: "Bearer " + token, origin: "", "x-pirlo-agent": "main",
      "x-pirlo-session": randomBytes(32).toString("hex") }
    const [view] = (await call(WORKER, "/v1/access", undefined, gateway)).filter(c => c.operation === "view")
    const camera = view.inputs.find(i => i.name === "camera")
    assert.deepEqual(camera.options.map(o => o.label), ["Front Door", "Garage", "Backyard"])
    const unknown = await fetch(WORKER + "/v1/grants", { method: "POST", headers: { "content-type": "application/json",
      ...gateway, "x-pirlo-call": "call-0" }, body: JSON.stringify({ resource: view.resource, operation: "view",
      purpose: "Check the porch", seconds: 60, values: { camera: "ffffffffffffffffffffffff" } }) })
    assert.equal(unknown.status, 422, "a camera the console does not list is refused")
    const asked = await call(WORKER, "/v1/grants", { resource: view.resource, operation: "view", purpose: "Check the porch",
      seconds: 60, values: { camera: camera.options[0].id } }, { ...gateway, "x-pirlo-call": "call-1" })
    assert.equal(asked.state, "requested")
    await phone.goto(PHONE + "/console/#grant/" + asked.id)
    const card = phone.locator("#grant-" + asked.id)
    await card.locator(".values").getByText("Front Door").waitFor()
    assert.match(await card.innerText(), /View cameras · UniFi Protect[\s\S]*Camera: Front Door/)
    await capture("request-values")
    await card.getByRole("button", { name: "Deny" }).tap()
    await phone.locator("#grant-" + asked.id + ".request").waitFor({ state: "detached" })

    // Approved: the card names each OpenShell step while the agent's sandbox is set up.
    const again = await call(WORKER, "/v1/grants", { resource: view.resource, operation: "view", purpose: "Check the porch",
      seconds: 60, values: { camera: camera.options[0].id } }, { ...gateway, "x-pirlo-call": "call-2" })
    await phone.goto(PHONE + "/console/#grant/" + again.id)
    await phone.locator("#grant-" + again.id).getByRole("button", { name: "Approve" }).tap()
    await phone.goto(PHONE + "/console/#grant/" + again.id)
    const setup = phone.locator("#grant-" + again.id)
    await setup.locator(".waiting small").filter({ hasText: /^Step \d of 6$/ }).first().waitFor()
    assert.match(await setup.locator(".waiting").innerText(), /OpenShell/)
    await capture("grant-setup")
    await setup.locator(".pill, .state").filter({ hasText: "Active" }).first().waitFor()
    assert.equal(await setup.locator(".waiting").count(), 0, "no step once the grant is active")

    // Alerts: the Agents page offers them on this device. A registered device is told when a request waits.
    // A new phone has not been asked about notifications yet. Headless builds differ (some always report
    // "denied"), so present that starting state, then load the page fresh.
    await phone.addInitScript(() => Object.defineProperty(Notification, "permission", { get: () => "default" }))
    await phone.goto(PHONE + "/console/#agents")
    await phone.reload()
    await phone.locator("#alerts").getByText("Get an alert when an agent asks").waitFor()
    await phone.locator("#alerts").getByRole("button", { name: "Turn on alerts" }).waitFor()
    await capture("alerts")
    const deviceKey = require("node:crypto").createECDH("prime256v1")
    deviceKey.generateKeys()
    const endpoint = "https://fcm.googleapis.com/fcm/send/onboard-test"
    await call(PHONE, "/v1/push/subscribe", { endpoint, keys: { p256dh: deviceKey.getPublicKey().toString("base64url"),
      auth: Buffer.alloc(16, 1).toString("base64url") } })
    const refused = await fetch(WORKER + "/v1/push/subscribe", { method: "POST", headers: { "content-type": "application/json",
      ...gateway, "x-pirlo-call": "call-alerts" }, body: JSON.stringify({ endpoint, keys: {} }) })
    assert.ok([403, 404].includes(refused.status), "a gateway cannot register devices")

    // A first request: nothing decided for Network yet. The card offers Never; Approve keeps Ask.
    const [network] = (await call(WORKER, "/v1/access", undefined, gateway)).filter(c => c.operation === "view" && c.mode === "first")
    assert.ok(network, "an undecided operation is offered to the agent")
    const first = await call(WORKER, "/v1/grants", { resource: network.resource, operation: "view", purpose: "List devices",
      seconds: 60 }, { ...gateway, "x-pirlo-call": "call-3" })
    await phone.goto(PHONE + "/console/#grant/" + first.id)
    const firstCard = phone.locator("#grant-" + first.id)
    await firstCard.getByText(/First request/).waitFor()
    assert.deepEqual(alerted.map(a => [a.url, a.encoding]), [[endpoint, "aes128gcm"]], "one encrypted alert, to the device")
    await firstCard.getByRole("button", { name: "Never allow this" }).waitFor()
    await capture("first-request")
    await firstCard.getByRole("button", { name: "Approve" }).tap()
    await phone.goto(PHONE + "/console/#agents")
    await phone.locator(".agent").first().waitFor()
    await phone.locator(".agent").filter({ hasText: "UniFi Network" }).filter({ hasText: /View network[\s\S]*Ask every time/ }).first().waitFor()

    // A page left open across an update reloads itself, so no decision is made with old code.
    await phone.goto(PHONE + "/console/#agents")
    await phone.locator(".agent").first().waitFor()
    // A request still in flight when the page reloads is cancelled; that is expected here.
    await phone.route("**/v1/console", async route => {
      try {
        const response = await route.fetch()
        await route.fulfill({ response, json: { ...(await response.json()), build: "updated0000" } })
      } catch {}
    })
    // Reloaded once; it then sees the faked build as its own. Back to the real build, it reloads again.
    await phone.waitForEvent("load", { timeout: 15000 })
    await phone.waitForResponse(r => r.url().endsWith("/v1/console"), { timeout: 15000 })
    await phone.unroute("**/v1/console")
    await phone.waitForEvent("load", { timeout: 15000 })
    await phone.locator(".agent").first().waitFor()

    for (const key of [PROTECT_KEY, NETWORK_KEY, WRONG_KEY]) {
      assert.ok(!seen.some(body => body.includes(key)), "a key came back in a response")
      for (const page of [phone, desk]) assert.ok(!(await page.content()).includes(key), "a key is on a page")
    }
    assert.deepEqual(errors, [])
    console.log("Phone onboarding: Protect via the desktop key page and Network on the phone, both working.")
  } catch (error) {
    const pages = browser?.contexts().flatMap(c => c.pages()) ?? []
    if (pages[0]) {
      await pages[0].screenshot({ path: "artifacts/onboard-failure.png", scale: "css" }).catch(() => {})
      console.error((await pages[0].locator("main").innerText().catch(() => "")).slice(0, 1500))
    }
    throw error
  } finally {
    server.kill()
    await browser?.close()
  }
}

run().catch(error => {
  console.error(error)
  process.exit(1)
})
