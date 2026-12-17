const { chromium, webkit } = require("playwright")
const assert = require("node:assert/strict")
const { pathToFileURL } = require("node:url")

async function run(engine) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({ viewport: {width:390,height:844}, deviceScaleFactor:2, hasTouch:true, isMobile:true })
    page.setDefaultTimeout(5000)
    const errors = []
    page.on("pageerror", err => { console.error(err.message); errors.push(err.message) })
    page.on("request", req => { if (/^https?:/.test(req.url())) errors.push("External request") })
    await page.goto(pathToFileURL("artifacts/Pirlo-preview.html").href)
    await page.locator(".hero").waitFor()
    await page.evaluate(() => document.fonts.ready)
    assert.equal(await page.locator(".tile").count(),5)
    const capture = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const prefix = engine === webkit ? "webkit-" : ""
      await page.screenshot({path:"artifacts/"+prefix+name+".png",fullPage:true})
    }
    await capture("mobile")
    if (engine === chromium) await page.screenshot({path:"artifacts/console.png", scale:"css"})
    await page.locator(".hero").tap()
    await capture("approvals")
    await page.locator("input").first().fill("60")
    await page.getByText("Approve",{exact:true}).first().click()
    await page.locator("#confirm").click()
    await page.locator("#back").click()
    await page.locator('a[href="#active"]').click()
    await page.getByText("Revoke access").first().click()
    await page.locator("#confirm").click()
    await page.getByText("Closing",{exact:true}).waitFor()
    await page.locator("#back").click()
    await page.getByText("Reset demo").click()
    await page.waitForTimeout(500)
    for (const view of ["vault","agents","activity"]) {
      await page.locator('a[href="#'+view+'"]').click()
      await page.locator("h1").waitFor()
      await page.locator("#back").click()
    }
    for (const width of [320,375,430,768,1280]) {
      await page.setViewportSize({width,height:width < 375 ? 640 : 850})
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await page.waitForTimeout(4400)
    await capture("desktop")
    assert.deepEqual(errors,[])
    console.log("PASS:", engine.name(), "five views, preview offline, mobile actions, 320–1280 px")
  } finally { await browser.close() }
}
run(chromium).then(() => run(webkit)).catch(error => { console.error(error); process.exitCode = 1 })
