// The owner's Vault on a phone, against a live controller and live OpenShell.
// Keys arrive in the environment only. The page, its requests and its responses must never show one.
const { chromium } = require("playwright")
const { mkdirSync } = require("node:fs")
const assert = require("node:assert/strict")
const base = "http://127.0.0.1:18767"
const { PIRLO_OWNER: owner, VAULT_KEY: key, VAULT_WRONG: wrong } = process.env
assert.ok(owner && key && wrong)

async function run() {
  mkdirSync("artifacts", { recursive: true })
  const browser = await chromium.launch()
  const errors = [], seen = []
  let failure = async () => {}
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true })
    context.setDefaultTimeout(60000)
    const page = await context.newPage()
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", req => { if (!req.url().startsWith(base + "/")) errors.push("external request") })
    // Every response the console receives, kept for the key scan.
    page.on("response", async response => {
      if (response.url().includes("/v1/")) seen.push(await response.text().catch(() => ""))
    })
    failure = async () => {
      // The Vault view holds no key: it is safe to keep for diagnosis.
      await page.screenshot({ path: "artifacts/vault-failure.png", scale: "css" }).catch(() => {})
      console.error((await page.locator("main").innerText().catch(() => "")).slice(0, 2000))
    }
    await page.goto(base + "/console/#vault")
    await page.locator("#token").fill(owner)
    await page.getByRole("button", { name: "Unlock console" }).click()
    await page.locator("#vault-add").waitFor()

    // Add with the wrong key first: the test must show OpenShell sent it and the camera refused it.
    await page.locator("#vault-host").selectOption("host.openshell.internal")
    await page.locator("#vault-port").selectOption("18766")
    await page.locator("#vault-field-camera").fill("demo")
    await page.locator("#vault-field-preset").fill("1")
    await page.locator("#vault-key").fill(wrong)
    // The history panel repeats earlier labels, so every wait targets this item's own state or the
    // exact notice, which the console shows only once it accepts taps again.
    const notice = text => page.locator("#notice").filter({ hasText: text }).waitFor()
    const lastTest = pattern => page.locator('article[id^="vault-"] dd').filter({ hasText: pattern }).first()
      .waitFor({ timeout: 180000 })
    // Changes wait while a test sandbox is being removed, as the owner would.
    const settled = () => page.getByText("A test sandbox is still being removed").waitFor({ state: "detached", timeout: 180000 })
    await page.getByRole("button", { name: "Save to OpenShell" }).tap()
    await notice("Saved to OpenShell")
    await page.getByRole("button", { name: "Rotate key" }).waitFor()
    assert.equal(await page.locator("#vault-key").count(), 0, "the key field must be gone once saved")
    await page.getByRole("button", { name: "Test", exact: true }).tap()
    await notice("Test started")
    // A test provisions and removes a sandbox; the API lab allows it two minutes too.
    await lastTest(/^Key rejected · /)
    await settled()

    await page.getByRole("button", { name: "Rotate key" }).tap()
    await page.locator("#vault-new-key").fill(key)
    await page.getByRole("button", { name: "Rotate", exact: true }).tap()
    await notice("Key rotated in OpenShell")
    await lastTest(/^Not tested yet$/)
    await settled()
    await page.getByRole("button", { name: "Test", exact: true }).tap()
    await notice("Test started")
    await lastTest(/^Passed · /)
    await settled()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: "artifacts/vault.png", scale: "css" })
    const shown = await page.content()

    await page.getByRole("button", { name: "Remove", exact: true }).tap()
    await page.locator("#confirm").tap()
    await page.locator("#vault-add").waitFor()

    for (const secret of [key, wrong]) {
      assert.ok(!shown.includes(secret), "key on the page")
      assert.ok(!(await page.content()).includes(secret), "key on the page after removal")
      assert.ok(!seen.some(body => body.includes(secret)), "key in a response to the console")
    }
    assert.deepEqual(errors, [])
    console.log("PASS: on a phone the owner added, tested, rotated, retested and removed a key; the page never showed it")
  } catch (error) {
    await failure()
    throw error
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exit(1) })
