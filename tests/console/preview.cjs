const { chromium, webkit } = require("playwright")
const assert = require("node:assert/strict")
const { pathToFileURL } = require("node:url")
const { execFileSync } = require("node:child_process")

// Build a saved scope for another provider and operation with the controller's own loader.
const alternate = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
  `const { loadServices } = await import(${JSON.stringify(pathToFileURL("controller/catalog.ts").href)})
   const [service] = loadServices(["tests/console/alternate.yaml"])
   process.stdout.write(JSON.stringify(service.scope("triage", service.fixed)))`],
  { encoding: "utf8" }))

// An MCP grant's saved scope, built the same way from the MCP lab's service file.
const mcpScope = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e",
  `const { loadServices } = await import(${JSON.stringify(pathToFileURL("controller/catalog.ts").href)})
   const [service] = loadServices(["tests/mcp/service.json"])
   const [op] = Object.keys(service.operations)
   process.stdout.write(JSON.stringify(service.scope(op, { service: service.id, provider: "camera-mcp-test",
     host: "host.openshell.internal", port: 18773, fields: {}, item: "00000000-0000-4000-8000-0000000000aa", revision: "r1" })))`],
  { encoding: "utf8" }))

// Show a grant that is not in the sample set, then refresh the console from the sample API.
async function inject(page, grant) {
  await page.evaluate(g => {
    sample.grants.push({ client: "openclaw/" + g.asserted.agent + "/alt", decisionDue: Date.now() + 120000,
      requestedSeconds: 120, sandbox: "pirlo-alternate", state: "requested", ...g })
    location.hash = "grant/" + g.id
    return sync(true)
  }, grant)
}

async function run(engine) {
  const browser = await engine.launch()
  try {
    const page = await browser.newPage({ viewport: {width:390,height:844}, deviceScaleFactor:2, hasTouch:true, isMobile:true })
    page.setDefaultTimeout(10000)
    const errors = []
    page.on("pageerror", err => { console.error(err.message); errors.push(err.message) })
    page.on("request", req => { if (/^https?:/.test(req.url())) errors.push("External request") })
    await page.goto(pathToFileURL("artifacts/Pirlo-preview.html").href)
    await page.locator(".request").first().waitFor()
    await page.evaluate(() => document.fonts.ready)
    const capture = async name => {
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      const prefix = engine === webkit ? "webkit-" : ""
      await page.screenshot({path:"artifacts/"+prefix+name+".png",fullPage:true,scale:"css"})
    }
    const requests = page.locator(".request")
    const first = requests.first()
    assert.equal(await requests.count(), 2)
    assert.equal(await page.locator("input, select:visible, details[open]").count(), 0)
    assert.equal(await first.locator(".duration").innerText(), "2 min")
    assert.ok(await requests.last().evaluate(el => el.getBoundingClientRect().bottom <= innerHeight))
    await capture("approvals")
    await first.getByText("See details").tap()
    await first.locator("select").selectOption("60")
    assert.equal(await first.locator(".duration").innerText(), "1 min")
    await capture("details")
    await first.getByText("Hide details").tap()
    await first.locator('[data-action="approve"]').tap()
    await page.getByText("Front Door Checker approved").waitFor()
    await page.locator(".request").nth(1).waitFor({state:"detached"})
    assert.equal(await first.locator("h2").innerText(), "Camera Status")
    await first.locator('[data-action="deny"]').tap()
    await page.getByText("All caught up").waitFor()
    await page.locator("#back").tap()
    await page.locator('a[href="#active"]').tap()
    await page.getByText("Revoke access").first().tap()
    await page.locator("#confirm").tap()
    await page.getByText("Closing",{exact:true}).waitFor()
    await page.getByText("Reset demo").click()
    await page.locator(".hero").waitFor()
    await page.locator("#notice").waitFor({state:"hidden"})
    assert.equal(await page.locator(".tile").count(),5)
    await capture("mobile")
    if (engine === chromium) await page.screenshot({path:"artifacts/console.png", scale:"css"})
    for (const view of ["vault","agents","activity","approvals"]) {
      await page.locator('a[href="#'+view+'"]').tap()
      await page.locator("h1").waitFor()
      await page.locator("#back").tap()
    }
    for (const width of [320,375,430,768,1280]) {
      await page.setViewportSize({width,height:width < 375 ? 640 : 850})
      await page.locator(".hero").tap()
      await first.waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await first.getByText("See details").tap()
      await first.getByText("Technical details").tap()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      await page.locator("#back").tap()
      await page.locator(".hero").waitFor()
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
    }
    await capture("desktop")
    // Follow a single request link, accept the default and verify the exact duration.
    const link = await page.evaluate(() => sample.grants.find(g => g.state === "requested").id)
    await page.evaluate(id => { location.hash = "grant/" + id }, link)
    await page.getByRole("heading", {name:"Access request"}).waitFor()
    assert.equal(await requests.count(), 1)
    await first.locator('[data-action="approve"]').tap()
    await page.locator(".pill.active").waitFor()
    const granted = await page.evaluate(id => {
      const g = sample.grants.find(g => g.id === id)
      const event = sample.activity.find(e => e.grant_id === id && e.state === "approved")
      return g.deadline - event.at
    }, link)
    assert.ok(granted > 119900 && granted <= 120000)

    // Another provider and operation: the card, details and destination follow the saved scope.
    const altId = "00000000-0000-4000-8000-000000000101"
    await inject(page, { id: altId, scope: alternate, revision: "alt-revision",
      asserted: { agent: "triage", task: "alt", purpose: "Label the new issue." } })
    const alt = page.locator("#grant-" + altId)
    await alt.waitFor()
    // The card names the operation and service; its description sits in the details. All of it is text, never markup.
    assert.equal(await alt.locator(".operation").innerText(), "Label one issue · Issue Tracker <test>")
    assert.equal(await alt.locator("b, img, script").count(), 0)
    assert.equal(await alt.locator(".glyph svg.write").count(), 1)
    await alt.getByText("See details").tap()
    await alt.getByText("Technical details").tap()
    const details = await alt.locator("#scope-" + altId).innerText()
    for (const text of ["Issue Tracker <test>", "api.tracker.test:8443", "Read issue 7 & add the <b>triaged</b> label. Nothing else.",
      "GET /repos/demo/issues/7", "POST /repos/demo/issues/7/labels"]) assert.ok(details.includes(text), text)
    assert.equal(await alt.locator("dd").filter({ hasText: /^tracker$/ }).count(), 1)
    for (const text of ["camera", "host.openshell.internal", "preset"]) assert.ok(!details.toLowerCase().includes(text), text)
    await alt.locator('[data-action="approve"]').tap()
    await page.getByText("triage approved").waitFor()
    await page.getByText("Issue Tracker <test> · Label one issue").waitFor()

    // An MCP request: the tool and the values the agent may pass, then approval.
    const mcpId = "00000000-0000-4000-8000-000000000301"
    await inject(page, { id: mcpId, scope: mcpScope, revision: "mcp-revision",
      asserted: { agent: "porch", task: "mcp", purpose: "Point the front door camera at its saved position." } })
    const tool = page.locator("#grant-" + mcpId)
    await tool.waitFor()
    assert.equal(await tool.locator(".operation").innerText(), "move_camera · MCP camera lab")
    assert.equal((await tool.locator(".values").innerText()).replace(/\s+/g, " "), "camera: front_door preset: 1")
    assert.equal(await tool.locator(".glyph svg.write").count(), 1)
    await tool.getByText("See details").tap()
    await tool.getByText("Technical details").tap()
    const mcpDetails = await tool.locator("#scope-" + mcpId).innerText()
    for (const text of ["tools/call move_camera", "host.openshell.internal:18773", "camera-mcp-test", "Pirlo calls the approved MCP tool"])
      assert.ok(mcpDetails.includes(text), text)
    await tool.locator('[data-action="approve"]').tap()
    await page.getByText("porch approved").waitFor()
    await page.getByText("MCP camera lab · move_camera · camera: front_door · preset: 1").waitFor()

    // MCP scopes that open more than the grant's one tool, or that the console cannot match, fail closed.
    const mcpBad = change => { const s = structuredClone(mcpScope); change(s, s.policy.network_policies["camera-mcp-test"].endpoints[0]); return s }
    const mcpBroken = [
      mcpBad((s, e) => { e.rules.at(-1).allow.tool.any.push("delete_camera") }),
      mcpBad((s, e) => { e.rules.at(-1).allow.tool.any = ["delete_camera"] }),
      mcpBad((s, e) => { e.rules.push({ allow: { method: "resources/read" } }) }),
      mcpBad((s, e) => { e.rules.at(-1).allow.path = "/mcp" }),
      mcpBad((s, e) => { e.protocol = "rest" }),
      mcpBad((s, e) => { e.port = 18774 }),
      mcpBad(s => { s.mcp.rule.arguments.preset = 1 }),
      mcpBad(s => { delete s.mcp }),
    ]
    for (const [i, scope] of mcpBroken.entries()) {
      const id = "00000000-0000-4000-8000-00000000040" + i
      await inject(page, { id, scope, revision: "mcp-bad-" + i, asserted: { agent: "porch", task: "mcp-bad-" + i, purpose: "x" } })
      const card = page.locator("#grant-" + id)
      await card.getByText("Can't show what this asks for. Approval is off.").waitFor()
      assert.equal(await card.locator('[data-action="approve"], details').count(), 0, "MCP case " + i)
      await card.locator('[data-action="deny"]').tap()
      await page.getByText("porch denied").first().waitFor()
    }

    // A scope the console cannot read fails closed: no approval, no details, deny still works.
    const broken = structuredClone(alternate)
    broken.policy.network_policies.other = broken.policy.network_policies.tracker
    const unbound = structuredClone(alternate)
    delete unbound.policy.network_policies.tracker.endpoints[0].credential_binding
    for (const [i, scope] of [broken, unbound, { title: "No policy" }].entries()) {
      const id = "00000000-0000-4000-8000-00000000020" + i
      await inject(page, { id, scope, revision: "bad-" + i, asserted: { agent: "triage", task: "bad-" + i, purpose: "x" } })
      const card = page.locator("#grant-" + id)
      await card.getByText("Can't show what this asks for. Approval is off.").waitFor()
      assert.equal(await card.locator('[data-action="approve"], details').count(), 0)
      assert.equal(await card.locator('[data-action="deny"]').count(), 1)
    }
    await page.locator('[data-action="deny"]').tap()
    await page.getByText("triage denied").waitFor()
    assert.deepEqual(errors,[])
    console.log("PASS:", engine.name(), "five views, preview offline, mobile actions, 320–1280 px, scope-driven cards, MCP requests")
  } finally { await browser.close() }
}
run(chromium).then(() => run(webkit)).catch(error => { console.error(error); process.exitCode = 1 })
