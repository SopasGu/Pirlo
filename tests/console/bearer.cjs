// A service that takes a bearer token, from the phone: import its description, see and change how the key
// is sent, review it, then paste a token on the phone and on the desktop key page. The controller app is
// real; OpenShell, the network and Tailscale Serve are the stand-ins from onboard-server.ts.
const { chromium } = require("playwright")
const { spawn } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const { mkdirSync } = require("node:fs")
const { join } = require("node:path")
const assert = require("node:assert/strict")

const PHONE = "http://127.0.0.1:18787", DESK = "http://127.0.0.1:18788"
// Longer than an API key may be, as signed tokens often are.
const TOKEN = "synthetic." + randomBytes(1200).toString("base64url"), SECOND = "synthetic." + randomBytes(1200).toString("base64url")

async function run() {
  mkdirSync("artifacts", { recursive: true })
  const server = spawn(process.execPath, ["tests/console/onboard-server.ts"],
    { env: { ...process.env, ONBOARD_CLIENT: randomBytes(32).toString("hex") }, stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((resolve, reject) => {
    server.stdout.on("data", d => String(d).includes("ready") && resolve())
    server.on("exit", code => reject(new Error("stand-in exited " + code)))
  })
  const seen = [], errors = []
  let browser
  try {
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
    const desk = await browser.newPage({ viewport: { width: 1100, height: 700 } })
    for (const page of [phone, desk]) {
      page.setDefaultTimeout(15000)
      page.on("pageerror", e => errors.push(e.message))
      page.on("response", async r => { if (r.url().includes("/v1/")) seen.push(await r.text().catch(() => "")) })
    }
    const capture = async name => {
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll")
      await phone.screenshot({ path: `artifacts/bearer-${name}.png`, scale: "css", fullPage: true })
    }
    const tap = name => phone.getByRole("button", { name, exact: true }).tap()

    // The description lists a bearer token, so Pirlo starts there. The owner can see and change it.
    await phone.goto(PHONE + "/console/#catalog")
    await phone.locator("#import-file").setInputFiles(join(__dirname, "bearer-openapi.yaml"))
    await phone.getByRole("heading", { name: "Choose operations" }).waitFor()
    assert.equal(await phone.locator("#import-auth").inputValue(), "bearer")
    const keys = () => phone.locator("[data-key]").evaluateAll(all => all.map(i => i.dataset.key))
    const all = ["GET /v1/me", "GET /v1/notes", "DELETE /v1/notes", "POST /v1/search", "GET /v1/status"]
    assert.deepEqual((await keys()).sort(), [...all].sort())
    await phone.locator("#import-title").fill("Notes")
    await phone.locator('[data-key="GET /v1/notes"]').check()
    await phone.locator('[data-key="GET /v1/status"]').check()
    await phone.locator("#import-auth").selectOption("api_key")
    await phone.getByText("The description lists no key sent this way").waitFor()
    assert.deepEqual(await keys(), ["GET /v1/status"])
    await phone.locator("#import-auth").selectOption("bearer")
    await phone.locator('[data-key="GET /v1/notes"]').check()
    // What was typed and still fits is kept.
    assert.equal(await phone.locator("#import-title").inputValue(), "Notes")
    assert.ok(await phone.locator('[data-key="GET /v1/status"]').isChecked())
    await phone.locator("#import-test").selectOption("GET /v1/me")
    await phone.getByText("Not importable (1)").tap()
    await phone.getByText(/Takes a key sent another way · needs basic auth/).waitFor()
    await capture("choose")
    assert.ok(!/ignore previous|X-Other/i.test(await phone.locator("main").innerText()), "description prose reached the page")

    // The review says how the key is sent before anything is saved.
    await tap("Review")
    const review = phone.locator("#import-review")
    await review.getByText("Authorization: Bearer").waitFor()
    await review.getByText("pirlo-bearer").waitFor()
    await capture("review")
    await phone.locator("#import-ok").check()
    await tap("Add to Pirlo")

    // The key step asks for a token, and catches a pasted "Bearer …" instead of saving it.
    await phone.getByRole("button", { name: /notes\.example\.com/ }).tap()
    await phone.getByRole("heading", { name: "Bearer token" }).waitFor()
    await phone.getByText("Paste the token alone, without the word Bearer.").waitFor()
    await capture("token")
    await phone.locator("#vault-key").fill("Bearer " + TOKEN.slice(0, 100))
    await tap("Save")
    await phone.locator(".wizard .warn").getByText("Paste the token alone").waitFor()
    await phone.locator("#vault-key").fill(TOKEN)
    assert.equal(await phone.locator("#vault-key").inputValue(), TOKEN, "a long token is not cut")
    await tap("Save")
    await phone.getByText("Who can ask for it?").waitFor()
    await phone.getByRole("button", { name: /^(Skip|Done)$/ }).tap()
    const item = phone.locator(".item").filter({ hasText: "Notes" })
    await item.filter({ hasText: "Working" }).waitFor()

    // A new token follows the same rules.
    await item.getByRole("button", { name: "New key" }).tap()
    await phone.locator("#vault-new-key").fill("bearer " + SECOND.slice(0, 100))
    await phone.locator("dialog").getByRole("button", { name: "Save", exact: true }).tap()
    await phone.locator("dialog #vault-key-hint.warn").waitFor()
    await phone.locator("#vault-new-key").fill(SECOND)
    await phone.locator("dialog").getByRole("button", { name: "Save", exact: true }).tap()
    await item.filter({ hasText: "Not checked" }).waitFor()
    await item.getByRole("button", { name: "Remove" }).tap()
    await phone.locator("#confirm").tap()
    await item.waitFor({ state: "detached" })

    // The desktop key page takes the same token.
    await tap("Add a key")
    await phone.getByRole("button", { name: /Notes/ }).tap()
    await phone.getByRole("button", { name: /notes\.example\.com/ }).tap()
    await phone.getByRole("button", { name: "Paste it on your PC instead" }).tap()
    await desk.goto(DESK + "/")
    await desk.getByText(/Notes · notes\.example\.com/).waitFor()
    await desk.getByText("Paste the token alone, without the word Bearer.").waitFor()
    await desk.locator("#key").fill("Bearer " + TOKEN.slice(0, 100))
    await desk.getByRole("button", { name: "Send" }).click()
    await desk.locator("#hint.warn").waitFor()
    await desk.locator("#key").fill(TOKEN)
    await desk.screenshot({ path: "artifacts/bearer-desktop-key-page.png" })
    await desk.getByRole("button", { name: "Send" }).click()
    await desk.getByText("Saved. Continue on your phone.").waitFor()
    assert.ok(await desk.locator("#hint").isHidden())
    await phone.getByText("Who can ask for it?").waitFor()

    for (const token of [TOKEN, SECOND]) {
      assert.ok(!seen.some(body => body.includes(token.slice(0, 60))), "a token came back in a response")
      for (const page of [phone, desk]) assert.ok(!(await page.content()).includes(token.slice(0, 60)), "a token is on a page")
    }
    assert.deepEqual(errors, [])
    console.log("Phone bearer import: the way the key is sent was shown, changed, reviewed and used; a pasted Bearer was caught.")
  } catch (error) {
    const pages = browser?.contexts().flatMap(c => c.pages()) ?? []
    if (pages[0]) {
      await pages[0].screenshot({ path: "artifacts/bearer-failure.png", scale: "css" }).catch(() => {})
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
