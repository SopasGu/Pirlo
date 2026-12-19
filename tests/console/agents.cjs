// The owner's Agents view on a phone, against a controller in paired mode.
// The test also plays the OpenClaw gateway over HTTP, as the plugin would.
const { chromium } = require("playwright")
const { mkdirSync } = require("node:fs")
const assert = require("node:assert/strict")
const base = process.env.PIRLO_BASE ?? "http://127.0.0.1:18767"
const { PIRLO_OWNER: owner } = process.env
assert.ok(owner)

async function gatewayCall(token, path, { body, agent, session = "a".repeat(64), call } = {}) {
  const headers = { "Content-Type": "application/json" }
  if (token) headers.Authorization = "Bearer " + token
  if (agent) Object.assign(headers, { "X-Pirlo-Agent": agent, "X-Pirlo-Session": session })
  if (call) headers["X-Pirlo-Call"] = call
  const res = await fetch(base + "/v1/" + path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body) })
  return { status: res.status, data: await res.json() }
}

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
    page.on("request", req => { if (!req.url().startsWith(base + "/")) errors.push("external request") })
    await page.goto(base + "/console/#agents")
    await page.locator("#token").fill(owner)
    await page.getByRole("button", { name: "Unlock console" }).click()

    // Pair: the owner creates a code, and the gateway trades it for a token.
    await page.getByRole("button", { name: "Pair a gateway" }).click()
    const code = (await page.locator("#pairing-code").innerText()).trim()
    assert.match(code, /^[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}-[2-9A-HJ-NP-Z]{4}$/)
    await page.screenshot({ path: "artifacts/agents-pairing.png", scale: "css" })
    await page.getByRole("button", { name: "Done" }).click()
    const paired = await gatewayCall(undefined, "pair", { body: { code, name: "home-gateway" } })
    assert.equal(paired.status, 200)
    const token = paired.data.token
    assert.equal((await gatewayCall(token, "agents", { body: { agents: ["front", "patrol"] } })).status, 200)

    // The new agents appear with nothing decided. With first requests off they may request nothing; with them
    // on, each undecided operation is offered as a first request. The switch is on the same page.
    const front = page.locator("article.agent").filter({ has: page.locator("h2", { hasText: /^front$/ }) })
    await front.waitFor()
    const cell = front.locator("button.rule").first()
    const firstAsk = page.locator("#first-ask input[data-action=first-ask]")
    if (await firstAsk.isChecked()) await firstAsk.click()
    await cell.locator(".mode", { hasText: "Not decided · can't ask" }).waitFor()
    assert.deepEqual((await gatewayCall(token, "access", { agent: "front" })).data, [])
    await firstAsk.click()
    await cell.locator(".mode", { hasText: "Asks the first time" }).waitFor()
    const offered = (await gatewayCall(token, "access", { agent: "front" })).data
    assert.ok(offered.length && offered.every(c => c.mode === "first"), JSON.stringify(offered))
    await firstAsk.click()
    await cell.locator(".mode", { hasText: "Not decided · can't ask" }).waitFor()

    // Automatic needs an explicit confirmation before it saves.
    await cell.click()
    await page.locator("dialog [name=rule-mode][value=auto]").check()
    await page.locator("#rule-hours").selectOption("8")
    await page.getByRole("button", { name: "Save" }).click()
    assert.ok(await page.locator("dialog").evaluate(d => d.open), "Automatic saved without confirmation")
    await page.locator("#rule-confirm").check()
    await page.screenshot({ path: "artifacts/agents-automatic.png", scale: "css" })
    await page.getByRole("button", { name: "Save" }).click()
    await cell.locator(".mode.auto", { hasText: "Automatic until" }).waitFor()
    const access = (await gatewayCall(token, "access", { agent: "front" })).data
    assert.equal(access.length, 1)
    assert.equal(access[0].mode, "auto")
    assert.ok(access[0].expires > Date.now() + 7.9 * 3600_000 && access[0].expires < Date.now() + 8.1 * 3600_000)
    // Another agent is untouched.
    assert.deepEqual((await gatewayCall(token, "access", { agent: "patrol" })).data, [])

    // Ask every time, capped at one minute: a request waits for the owner, who denies it.
    await cell.click()
    await page.locator("dialog [name=rule-mode][value=ask]").check()
    assert.ok(await page.locator("#rule-hours").isHidden())
    await page.locator("#rule-seconds").selectOption("60")
    await page.getByRole("button", { name: "Save" }).click()
    await cell.locator(".mode.ask", { hasText: "Ask every time · up to 1 min" }).waitFor()
    const [only] = (await gatewayCall(token, "access", { agent: "front" })).data
    const asked = await gatewayCall(token, "grants", { agent: "front", call: "call-1",
      body: { resource: only.resource, operation: only.operation, purpose: "Check the door", seconds: 60 } })
    assert.equal(asked.data.state, "requested")
    await page.goto(base + "/console/#approvals")
    const card = page.locator("#grant-" + asked.data.id)
    await card.locator("small", { hasText: "OpenClaw · home-gateway" }).waitFor()
    await page.screenshot({ path: "artifacts/agents-approval.png", scale: "css" })
    await card.getByRole("button", { name: "Deny" }).click()
    await card.waitFor({ state: "detached" })
    assert.equal((await gatewayCall(token, "grants/" + asked.data.id, { agent: "front" })).data.state, "denied")

    // Never: the rule goes, and so does what the agent may request.
    await page.goto(base + "/console/#agents")
    await cell.click()
    await page.locator("dialog [name=rule-mode][value=never]").check()
    await page.getByRole("button", { name: "Save" }).click()
    await cell.locator(".mode", { hasText: "Never" }).waitFor()
    assert.deepEqual((await gatewayCall(token, "access", { agent: "front" })).data, [])

    // Unpair: the token stops working and the agents leave the view.
    await page.getByRole("button", { name: "Unpair" }).click()
    await page.locator("#confirm").click()
    await front.waitFor({ state: "detached" })
    assert.equal((await gatewayCall(token, "access", { agent: "front" })).status, 401)
    // The history says who and what, even for agents that are gone. It starts collapsed.
    await page.locator("#policy-history > summary").click()
    await page.getByText("Gateway home-gateway unpaired").first().waitFor()
    await page.getByText("front removed").first().waitFor()
    await page.getByText(/^front: .+ set to Automatic$/).first().waitFor()
    await page.getByText(/^front: .+ set to Never$/).first().waitFor()
    await page.screenshot({ path: "artifacts/agents-history.png", scale: "css", fullPage: true })
    assert.deepEqual(errors, [])
    console.log("Agents view: paired, Automatic with confirmation, Ask with a denial, Never, and unpair")
  } catch (error) {
    await page?.screenshot({ path: "artifacts/agents-failure.png", scale: "css", fullPage: true }).catch(() => {})
    console.error((await page?.locator("main").innerText().catch(() => "") ?? "").slice(0, 2000))
    throw error
  } finally {
    await browser.close()
  }
}

run().catch(error => {
  console.error(error)
  process.exit(1)
})
