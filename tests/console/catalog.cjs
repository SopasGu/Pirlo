// The owner's service catalog on a phone: add a built-in service, import an OpenAPI description,
// review the exact routes, confirm, find the new service in the Vault, then remove both.
// PIRLO_SPEC names the description, PIRLO_IMPORT the choices as JSON: {base, operations, test, route}.
const { chromium } = require("playwright")
const { mkdirSync } = require("node:fs")
const { join } = require("node:path")
const assert = require("node:assert/strict")
const base = process.env.PIRLO_BASE ?? "http://127.0.0.1:18767"
const { PIRLO_OWNER: owner } = process.env
const spec = process.env.PIRLO_SPEC ?? join(__dirname, "openapi.yaml")
const choice = JSON.parse(process.env.PIRLO_IMPORT ?? JSON.stringify({
  base: "https://inventory.example.com/api", operations: ["GET /v1/items/{itemId}", "GET /v1/items"],
  test: "GET /v1/info", route: "GET /api/v1/items",
}))
assert.ok(owner)

async function run() {
  mkdirSync("artifacts", { recursive: true })
  const browser = await chromium.launch()
  const errors = []
  let page
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true })
    context.setDefaultTimeout(30000)
    page = await context.newPage()
    page.on("pageerror", error => errors.push(error.message))
    page.on("request", req => { if (!req.url().startsWith(base + "/")) errors.push("external request " + req.url()) })
    await page.goto(base + "/console/#vault")
    await page.locator("#token").fill(owner)
    await page.getByRole("button", { name: "Unlock console" }).click()

    // From the Vault to the catalog.
    await page.getByRole("link", { name: /More services/ }).click()
    await page.getByRole("heading", { name: "More services" }).waitFor()
    await page.screenshot({ path: "artifacts/catalog-home.png", scale: "css", fullPage: true })

    // A built-in service: one confirmation, and no agent gets anything.
    const network = page.locator("#native-network")
    await network.getByRole("button", { name: "Add to Pirlo" }).click()
    await page.getByText("Agents get nothing until you set a rule.").first().waitFor()
    await page.locator("#confirm").click()
    await network.getByText("Added.", { exact: true }).waitFor()

    // An OpenAPI description: Pirlo reads it and writes every label itself.
    await page.locator("#import-file").setInputFiles(spec)
    await page.getByRole("heading", { name: "Choose operations" }).waitFor()
    const text = await page.locator("main").innerText()
    assert.ok(!/ignore previous instructions/i.test(text), "description prose reached the page")
    await page.locator("#import-title").fill("Imported API")
    await page.locator("#import-base").fill(choice.base)
    for (const key of choice.operations) await page.locator(`[data-key="${key}"]`).check()
    await page.locator("#import-test").selectOption(choice.test)
    await page.screenshot({ path: "artifacts/catalog-choose.png", scale: "css", fullPage: true })
    await page.getByRole("button", { name: "Review" }).click()

    // The review shows the exact routes. Nothing is added until the owner confirms.
    const review = page.locator("#import-review")
    await review.getByText(choice.route).first().waitFor()
    assert.equal((await (await page.request.get(base + "/v1/catalog", { headers: { Authorization: "Bearer " + owner } }))
      .json()).registered.filter(r => r.kind === "openapi").length, 0)
    await page.screenshot({ path: "artifacts/catalog-review.png", scale: "css", fullPage: true })
    await review.getByRole("button", { name: "Add to Pirlo" }).click()
    assert.ok(await page.locator("#import-ok").evaluate(i => !i.validity.valid), "confirmation was not required")
    await page.locator("#import-ok").check()
    await review.getByRole("button", { name: "Add to Pirlo" }).click()

    // The Vault opens on the new service, ready for its key.
    await page.waitForURL(/#vault$/)
    await page.locator("#wizard").getByText("Imported API").waitFor()
    await page.screenshot({ path: "artifacts/catalog-vault.png", scale: "css", fullPage: true })
    const catalog = await (await page.request.get(base + "/v1/catalog", { headers: { Authorization: "Bearer " + owner } })).json()
    const imported = catalog.registered.find(r => r.kind === "openapi")
    assert.equal(imported.title, "Imported API")
    assert.equal(catalog.registered.length, 2)

    // Remove both. The history keeps the record.
    await page.goto(base + "/console/#catalog")
    for (const id of [imported.id, "network"]) {
      await page.locator(`[data-action="catalog-remove"][data-id="${id}"]`).click()
      await page.locator("#confirm").click()
      await page.locator(`[data-action="catalog-remove"][data-id="${id}"]`).waitFor({ state: "detached" })
    }
    await network.getByRole("button", { name: "Add to Pirlo" }).waitFor()
    await page.getByText("Removed · Imported API").waitFor()
    await page.getByText("Removed · UniFi Network").waitFor()
    await page.screenshot({ path: "artifacts/catalog-history.png", scale: "css", fullPage: true })
    assert.deepEqual(errors, [])
    console.log("Catalog: built-in add, OpenAPI import with review and confirmation, Vault hand-off, removal")
  } catch (error) {
    await page?.screenshot({ path: "artifacts/catalog-failure.png", scale: "css", fullPage: true })
    throw error
  } finally {
    await browser.close()
  }
}

run().catch(error => {
  console.error(error)
  process.exit(1)
})
