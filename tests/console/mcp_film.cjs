// The owner approves one MCP request on a phone-sized console, for the film. Synthetic lab only.
const { chromium } = require("playwright")
const { mkdirSync } = require("node:fs")
const base = process.env.PIRLO_BASE ?? "http://127.0.0.1:18767"
const { PIRLO_OWNER: owner, PIRLO_GRANT: id, PIRLO_OUT: out } = process.env
if (!owner || !id || !out) throw Error("PIRLO_OWNER, PIRLO_GRANT and PIRLO_OUT are required")

async function state() {
  const res = await fetch(base + "/v1/grants", { headers: { Authorization: "Bearer " + owner } })
  return (await res.json()).find(g => g.id === id)?.state
}

async function run() {
  mkdirSync(out, { recursive: true })
  const browser = await chromium.launch()
  try {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
    context.setDefaultTimeout(30000)
    const page = await context.newPage()
    await page.route("**/*", r => r.request().url().startsWith(base + "/") ? r.continue() : r.abort())
    const save = async name => {
      const text = await page.locator("body").innerText()
      if (text.includes(owner) || await page.locator("input[type=password]:visible").count()) throw Error("Capture refused")
      await page.screenshot({ path: `${out}/${name}.png` })
    }
    await page.goto(base + "/console/#grant/" + id)
    await page.locator("#token").fill(owner)
    await page.getByRole("button", { name: "Unlock console" }).click()
    await page.locator(".request").first().waitFor()
    await page.waitForTimeout(500)
    await save("request")
    await page.getByText("See details").first().click()
    await page.waitForTimeout(450)
    await save("details")
    await page.getByText("Hide details").first().click()
    await page.evaluate(() => window.scrollTo(0, 0))
    await page.waitForTimeout(300)
    const decision = page.waitForResponse(r => r.url().endsWith(id + "/decision"))
    await page.locator(`[data-action="approve"][data-id="${id}"]`).click()
    if ((await decision).status() !== 200) throw Error("decision failed")
    for (let i = 0; i < 240 && await state() !== "active"; i++) await page.waitForTimeout(250)
    if (await state() !== "active") throw Error("grant did not become active")
    await page.goto(base + "/console/#grant/" + id)
    await page.waitForTimeout(900)
    await save("active")
  } finally { await browser.close() }
}
run().catch(e => { console.error(String(e.message).replaceAll(owner, "MASK")); process.exitCode = 1 })
