const { chromium } = require("playwright")
const { spawn } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const { renameSync, existsSync, appendFileSync } = require("node:fs")
const { setTimeout: sleep } = require("node:timers/promises")
const assert = require("node:assert/strict")
const work = process.argv[2]
const base = "http://127.0.0.1:18767"
const token = () => randomBytes(32).toString("hex")
const owner = token(), client = token(), front = token(), status = token(), session = token()
for (const secret of [owner, client, front, status, session]) console.log("::add-mask::" + secret)

async function api(path, key, payload, expected = 200) {
  const response = await fetch(base + "/v1/" + path, {
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json", "X-Pirlo-Session": session },
    method: payload ? "POST" : "GET", body: payload && JSON.stringify(payload),
  })
  assert.equal(response.status, expected, path)
  return response.json()
}

// Worker-written code: move to the approved preset and read the snapshot.
const code = [
  "import http.client, os",
  "api = http.client.HTTPSConnection('host.openshell.internal', 18766, timeout=10)",
  "headers = {'X-API-Key': os.environ['PROTECT_API_KEY']}",
  "for method, path in [('POST', '/demo/ptz/goto/1'), ('GET', '/demo/snapshot')]:",
  "    api.request(method, '/proxy/protect/integration/v1/cameras' + path, headers=headers)",
  "    response = api.getresponse()",
  "    print(method, response.status, len(response.read()) > 0)",
].join("\n")

async function login(page, key) {
  await page.locator("#token").fill(key)
  await page.getByRole("button", {name:"Unlock console"}).click()
}

async function run() {
  const server = spawn(process.execPath, ["controller/server.ts"], { stdio: "inherit", env: {
    ...process.env, PIRLO_DB: work + "/browser.db", PIRLO_OWNER_TOKEN: owner, PIRLO_CLIENT_TOKEN: client,
    PIRLO_FRONT_TOKEN: front, PIRLO_STATUS_TOKEN: status,
  }})
  const cli = work + "/openshell"
  let browser
  try {
    for (let i = 0; i < 100; i++) {
      assert.equal(server.exitCode, null)
      try { await api("console", owner); break } catch { await sleep(100) }
    }
    await api("console", "", undefined, 401)
    await api("console", client, undefined, 403)
    await api("console", front, undefined, 403)
    const door = await api("grants", front, { task:"parcel", agent:"front", operation:"front",
      purpose:"Check for a delivery at the front door.", seconds:180 })
    const inventory = await api("grants", status, { task:"health", agent:"status", operation:"status",
      purpose:"Check camera connectivity.", seconds:90 })
    const errors = []
    browser = await chromium.launch()
    const context = await browser.newContext({ viewport:{width:390,height:844}, deviceScaleFactor:2, hasTouch:true })
    context.setDefaultTimeout(12000)
    context.on("page", page => {
      page.on("pageerror", error => errors.push(error.message))
      page.on("request", req => { if (!req.url().startsWith(base + "/")) errors.push("external request") })
    })
    const page = await context.newPage()
    const other = await context.newPage()
    const link = base + "/console/#grant/" + door.id
    await page.goto(link)
    assert.equal(await page.locator("article").count(), 0)
    await login(page, client)
    await page.getByText("A valid owner token is required.").waitFor()
    await login(page, owner)
    await page.getByText("Front Door Checker", {exact:true}).waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({path:"artifacts/request.png", scale:"css"})
    await page.getByText("See details").tap()
    await page.getByText("Technical details").tap()
    const technical = await page.locator("#technical-" + door.id).innerText()
    assert.ok(technical.includes(door.sandbox))
    assert.ok(technical.includes("/demo/ptz/goto/1"))
    await page.getByText("Hide details").tap()
    assert.ok(await page.evaluate(() => !localStorage.length && !sessionStorage.length))
    await page.locator("#back").click()
    await page.getByText("2 pending requests").waitFor()
    await page.evaluate(() => document.fonts.ready)
    await page.screenshot({path:"artifacts/owner.png",scale:"css"})
    await page.locator(".hero").click()
    const request = page.locator("#grant-" + door.id)
    await request.getByText("See details").tap()
    const choices = await request.locator("option").evaluateAll(options => options.map(el => Number(el.value)))
    assert.equal(choices[0],180)
    assert.ok(choices.every(s => s > 0 && s <= 180))
    await request.locator("select").selectOption("120")
    await request.getByText("Hide details").tap()
    assert.equal(await request.locator(".duration").innerText(), "2 min")
    await other.goto(link)
    await login(other, owner)
    await other.locator('[data-action="approve"]').waitFor()
    // Keep this authenticated tab on its previous snapshot until it submits.
    const snapshot = await api("console", owner)
    await other.route("**/v1/console", route => route.fulfill({json:snapshot}))
    const approved = page.waitForResponse(r => r.url().endsWith("/decision") && r.status() === 200)
    await request.locator('[data-action="approve"]').tap()
    const record = await (await approved).json()
    const history = await api("activity", owner)
    assert.equal(record.deadline - history.find(e => e.state === "approved").at,120000)
    const conflict = other.waitForResponse(r => r.url().endsWith("/decision"))
    await other.locator('[data-action="approve"]').tap()
    assert.equal((await conflict).status(),409)
    await other.getByText(/Request changed or expired/).waitFor()
    await other.close()
    await page.locator("#grant-" + door.id).waitFor({state:"detached"})
    await page.locator('[data-action="deny"]').tap()
    await page.getByText("All caught up").waitFor()
    assert.equal((await api("grants/" + inventory.id, owner)).state,"denied")
    console.log("PASS: owner authentication, deep link, narrowing, stale tab conflict and denial")

    await page.locator("#back").click()
    await page.locator('a[href="#active"]').click()
    await page.locator(".pill.active").waitFor({timeout:75000})
    const result = await api("grants/" + door.id + "/execute", front, {code})
    assert.deepEqual(result, {exit:0, output:"POST 204 False\nGET 200 True\n", truncated:false})
    console.log("PASS: real activation, worker-written code and status readback")
    // Make only this disposable controller lose its CLI, while the gateway keeps running.
    renameSync(cli, cli + ".offline")
    await page.locator('[data-action="revoke"]').tap()
    await page.locator("#confirm").tap()
    await page.getByText("Cleanup unconfirmed",{exact:true}).waitFor()
    await api("grants/" + door.id + "/execute", front, {code}, 409)
    renameSync(cli + ".offline", cli)
    await page.getByText("No open grants").waitFor({timeout:80000})
    assert.equal((await api("grants/" + door.id, owner)).state,"closed")
    await api("grants/" + door.id + "/decision", owner, {revision:door.revision,decision:"approve"},409)
    await page.locator("#back").click()
    await page.locator('a[href="#activity"]').click()
    await page.getByText("Closed · Front Door Checker").click()
    await page.getByText("Closed · revoked").waitFor()
    await page.locator("#lock").click()
    await page.locator("#token").waitFor()
    assert.ok(!(await page.locator("body").innerText()).includes(door.sandbox))
    assert.deepEqual(errors, [])
    console.log("PASS: cleanup failure visible, revocation verified after retry, lock clears session")
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, "### Pirlo mobile console\n\n" +
      "Chromium and WebKit checked five views and the offline sample. A mobile owner shortened a grant, denied another and revoked live OpenShell access. " +
      "The test rejected a stale tab and confirmed cleanup after a simulated CLI outage. Synthetic camera and credentials only.\n")
  } finally {
    if (existsSync(cli + ".offline")) renameSync(cli + ".offline", cli)
    server.kill()
    if (browser) await browser.close()
  }
}
run().catch(error => { console.error(error); process.exitCode = 1 })
