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
    const tap = name => page.getByRole("button", { name, exact: true }).tap()
    const notice = text => page.locator("#notice").filter({ hasText: text }).waitFor()
    const item = page.locator("article.item")
    // Changes wait while a check sandbox is being removed, as the owner would.
    const settled = () => page.getByText("Removing a check sandbox").waitFor({ state: "detached", timeout: 180000 })

    // Add with the wrong key first: the check must show OpenShell sent it and the camera refused it.
    await tap("Add a key")
    await page.locator("#wiz-port").selectOption("18766")
    await page.getByRole("button", { name: /host\.openshell\.internal/ }).tap()
    await page.locator("#vault-key").fill(wrong)
    await tap("Save")
    await page.getByRole("heading", { name: "Camera ID" }).waitFor()
    assert.equal(await page.locator("#vault-key").count(), 0, "the key field must be gone once saved")
    await page.locator("#wiz-input").fill("demo")
    await tap("Next")
    await page.getByRole("heading", { name: "Front door preset" }).waitFor()
    await page.locator("#wiz-input").fill("1")
    await tap("Next")
    // A check provisions and removes a sandbox; the API lab allows it two minutes too.
    await page.locator("#wizard").getByText("Key rejected").waitFor({ timeout: 180000 })
    await page.screenshot({ path: "artifacts/vault-rejected.png", scale: "css" })
    await settled()

    await tap("New key")
    await page.locator("#vault-new-key").fill(key)
    await page.locator("dialog").getByRole("button", { name: "Save", exact: true }).tap()
    await notice("Added")
    await item.filter({ hasText: "Working" }).waitFor({ timeout: 180000 })
    await settled()
    await item.getByRole("button", { name: "Check", exact: true }).tap()
    await item.filter({ hasText: "Checking…" }).waitFor()
    await item.filter({ hasText: "Working" }).waitFor({ timeout: 180000 })
    await settled()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({ path: "artifacts/vault.png", scale: "css" })
    const shown = await page.content()

    await tap("Remove")
    await page.locator("#confirm").tap()
    await item.waitFor({ state: "detached" })

    for (const secret of [key, wrong]) {
      assert.ok(!shown.includes(secret), "key on the page")
      assert.ok(!(await page.content()).includes(secret), "key on the page after removal")
      assert.ok(!seen.some(body => body.includes(secret)), "key in a response to the console")
    }
    assert.deepEqual(errors, [])
    console.log("PASS: on a phone the owner added a key, saw it refused, saved a new one, checked and removed it; the page never showed it")
  } catch (error) {
    await failure()
    throw error
  } finally {
    await browser.close()
  }
}

run().catch(error => { console.error(error); process.exit(1) })
