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
  const seen = [], errors = []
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

    await phone.getByRole("heading", { name: "Camera" }).waitFor()
    await phone.getByText("Reading the list with your key…").waitFor()
    await phone.getByRole("button", { name: "Front Door" }).waitFor()
    await capture("camera")
    await phone.getByRole("button", { name: "Front Door" }).tap()
    await phone.getByRole("heading", { name: "Front door preset" }).waitFor()
    assert.equal(await phone.locator("#wiz-input").inputValue(), "1")
    await capture("preset")
    await tap("Next")
    await phone.getByText("Who can ask for it?").waitFor()
    await capture("agents")
    await phone.getByRole("button", { name: "main", exact: true }).tap()
    await phone.getByRole("button", { name: /main\s*Can ask/ }).waitFor()
    await capture("agents-set")
    await tap("Done")
    await phone.locator(".item").filter({ hasText: "Front Door · 192.168.1.1" }).filter({ hasText: "Working" }).waitFor()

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
    await phone.getByText("Who can ask for it?").waitFor()
    await tap("Done")
    await phone.locator(".item").filter({ hasText: "Default · 192.168.1.1" }).filter({ hasText: "Working" }).waitFor()
    await capture("vault")

    // The agent can now ask for camera status only: moving the camera stays Never.
    await phone.goto(PHONE + "/console/#agents")
    await phone.locator("#agents-main, .agent").first().waitFor()
    await capture("rules")
    const main = phone.locator(".agent").filter({ has: phone.getByRole("heading", { name: "main" }) })
    assert.match(await main.innerText(), /Read camera status[\s\S]*Ask every time/)
    assert.match(await main.innerText(), /Check the front door[\s\S]*Never/)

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
