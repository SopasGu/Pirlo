// Run in the independent owner account. Never persist or log authentication data.
const assert = require("node:assert/strict")
const { readFileSync } = require("node:fs")
const { chromium } = require("playwright")
const { owner, gateway, requests, certDir } = JSON.parse(readFileSync(0, "utf8"))
const dashboard = "http://127.0.0.1:18789"
const pirlo = certDir ? process.env.PIRLO_OWNER_ORIGIN : "http://127.0.0.1:18767"
const prefix = pirlo + "/console/#grant/"
const mobile = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }

async function run() {
  const browser = await chromium.launch()
  try {
    const chat = await browser.newPage(mobile)
    await chat.route("**/*", route => new URL(route.request().url()).origin === dashboard
      ? route.continue() : route.abort())
    await chat.goto(dashboard + "/chat?session=agent:main:main#token=" + gateway)
    const links = chat.locator('a[href^="' + prefix + '"]')
    try {
      await links.nth(requests.length - 1).waitFor({state:"attached", timeout:18000})
    } catch {
      const diagnostics = await chat.evaluate(() => {
        const text = document.body.innerText
        return { signIn: /connect to gateway|sign in|unauthorized/i.test(text),
          pairing: /pairing required/i.test(text), reviewText: text.includes("in Pirlo"),
          linkCount: document.links.length, title: document.title.slice(0, 40) }
      })
      console.error("Control UI did not render the expected links", diagnostics)
      throw new Error("Missing OpenClaw dashboard links")
    }
    const urls = await links.evaluateAll(nodes => nodes.map(node => node.href))
    assert.deepEqual(new Set(urls), new Set(requests.map(r => prefix + r.id)))
    assert.equal(urls.length, requests.length)
    console.log("PASS: OpenClaw dashboard rendered exactly four grant links")
    const byUrl = new Map(requests.map(r => [prefix + r.id, r]))
    // Leave the unanswered card on screen while the controller deadline passes.
    urls.sort((a, b) => Number(byUrl.get(a).action === "ignore") - Number(byUrl.get(b).action === "ignore"))
    // Use only links from chat. A separate browser context keeps gateway state out of Pirlo.
    const page = await browser.newPage(certDir ? {
      ...mobile, ignoreHTTPSErrors: true,
      clientCertificates: [{ origin: pirlo, certPath: certDir + "/owner.pem", keyPath: certDir + "/owner.key" }],
    } : mobile)
    page.setDefaultTimeout(6000)
    await page.route("**/*", route => new URL(route.request().url()).origin === pirlo
      ? route.continue() : route.abort())
    for (const [i, url] of urls.entries()) {
      const request = byUrl.get(url)
      await page.goto(url)
      if (!i && !certDir) {
        await page.locator("#token").waitFor()
        assert.equal(await page.locator("article").count(), 0)
        await page.locator("#token").fill(owner)
        await page.getByRole("button", { name:"Unlock console" }).tap()
      }
      const card = page.locator("#grant-" + request.id)
      await card.waitFor()
      if (certDir) {
        assert.equal(await page.locator("#token").count(), 0)
        if (!i) {
          await page.reload()
          await card.waitFor()
          assert.ok(await page.evaluate(() => !localStorage.length && !sessionStorage.length))
          console.log("PASS: verified owner opened and reloaded a direct link without entering or storing a token")
        }
      }
      assert.equal(await page.locator("article").count(), 1)
      assert.equal(await card.locator("h2").innerText(),
        request.role === "front" ? "Front Door Checker" : "Camera Status")
      assert.equal(await card.locator(".duration").innerText(), "2 min")
      const action = request.action
      if (action === "ignore") {
        await card.locator(".pill.timed_out").waitFor({timeout:130000})
        assert.equal(await card.locator("[data-action]").count(), 0)
        console.log("PASS: unanswered request expired in the browser and lost its decision buttons")
        continue
      }
      if (action === "approve" && request.role === "front") {
        await card.getByText("See details").tap()
        await card.locator("select").selectOption("90")
        await card.getByText("Hide details").tap()
        assert.equal(await card.locator(".duration").innerText(), "1 min 30 sec")
      }
      const saved = page.waitForResponse(r => r.url() === pirlo + "/v1/grants/" + request.id + "/decision")
      await card.locator('[data-action="' + action + '"]').tap()
      assert.equal((await saved).status(), 200)
      await page.locator("#grant-" + request.id + ".request").waitFor({state:"detached"})
    }
    await page.locator("#lock").tap()
    if (certDir) {
      await page.getByRole("button", { name:"Show console" }).tap()
      await page.locator(".pill.timed_out").waitFor()
    } else await page.locator("#token").waitFor()
  } finally { await browser.close() }
}
run().catch(error => { console.error(error.message.replaceAll(owner || "[owner]", "[owner]").replaceAll(gateway, "[gateway]")); process.exitCode = 1 })
