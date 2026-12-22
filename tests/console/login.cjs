// Adding a website login from the phone, end to end, against the real controller app with stand-ins for
// OpenShell and Tailscale Serve (onboard-server.ts): a wrong password, a sign-in page that sends the
// password elsewhere, a page that needs another website, then an agent's request. Screenshots go to artifacts/.
const { chromium } = require("playwright")
const { spawn } = require("node:child_process")
const { randomBytes } = require("node:crypto")
const { mkdirSync } = require("node:fs")
const assert = require("node:assert/strict")

const PHONE = "http://127.0.0.1:18787", WORKER = "http://127.0.0.1:18786"
const client = randomBytes(32).toString("hex")
const PASSWORD = "synthetic pass " + randomBytes(12).toString("hex"), WRONG = "wrong " + randomBytes(12).toString("hex")

async function call(base, path, body, headers = {}) {
  const response = await fetch(base + path, { method: body ? "POST" : "GET", body: body && JSON.stringify(body),
    headers: { "content-type": "application/json", "x-pirlo-console": "1", origin: base, ...headers } })
  assert.equal(response.status, 200, path)
  return response.json()
}

async function run() {
  mkdirSync("artifacts", { recursive: true })
  const server = spawn(process.execPath, ["tests/console/onboard-server.ts"], { env: { ...process.env, ONBOARD_CLIENT: client },
    stdio: ["ignore", "pipe", "inherit"] })
  await new Promise((resolve, reject) => {
    server.stdout.on("data", d => String(d).includes("ready") && resolve())
    server.on("exit", code => reject(new Error("stand-in exited " + code)))
  })
  const seen = [], errors = []
  let browser
  try {
    browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {})
    const { code } = await call(PHONE, "/v1/pairings", {})
    const { token } = await call(WORKER, "/v1/pair", { code, name: "home" }, { origin: "" })
    await call(WORKER, "/v1/agents", { agents: ["main", "phone"] }, { authorization: "Bearer " + token })
    const phone = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, hasTouch: true, isMobile: true })
    phone.setDefaultTimeout(15000)
    phone.on("pageerror", e => errors.push(e.message))
    phone.on("response", async r => { if (r.url().includes("/v1/")) seen.push(await r.text().catch(() => "")) })
    let shot = 0
    const capture = async name => {
      assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth), "no sideways scroll")
      await phone.screenshot({ path: `artifacts/login-${String(++shot).padStart(2, "0")}-${name}.png`, scale: "css", fullPage: true })
    }
    const tap = name => phone.getByRole("button", { name, exact: true }).tap()

    // The owner starts from the Vault: nothing to add from the catalog first.
    await phone.goto(PHONE + "/console/#vault")
    await tap("Add a website login")
    await phone.getByText("The agent never gets the password.").waitFor()
    await capture("form")
    // A refused entry says why and keeps everything but the password.
    await phone.locator("#login-start").fill("http://shop.example.test/orders")
    await phone.locator("#login-user").fill("reader@example.test")
    await phone.locator("#login-password").fill(WRONG)
    await tap("Save")
    await phone.getByText("The website must start with https://.").first().waitFor()
    assert.equal(await phone.locator("#login-user").inputValue(), "reader@example.test")
    assert.equal(await phone.locator("#login-password").inputValue(), "")
    // A bare address is enough.
    await phone.locator("#login-start").fill("shop.example.test/orders")
    await phone.locator("#login-password").fill(WRONG)
    await phone.getByText("More options").tap()
    await phone.locator("#login-title").fill("Example Shop")
    await tap("Save")

    // The check narrates OpenShell's steps, then says what to do about a wrong password.
    await phone.getByText("Signing in once to check").waitFor()
    await phone.locator(".wizard .waiting").filter({ hasText: "Attaching the password as an OpenShell provider" }).waitFor()
    await phone.locator(".wizard .waiting").filter({ hasText: "Signing in to the website" }).waitFor()
    await capture("checking")
    await phone.getByRole("heading", { name: "Password refused" }).waitFor()
    await capture("wrong-password")
    await tap("New password")
    await phone.locator("#vault-new-key").fill(PASSWORD)
    await phone.locator("dialog").getByRole("button", { name: "Save", exact: true }).tap()

    // The page posts the password to another website: Pirlo stopped it, and only the owner can allow it.
    await phone.getByRole("heading", { name: "Password goes elsewhere" }).waitFor()
    await capture("elsewhere")
    await tap("Send the password to id.example.test")
    await phone.getByRole("heading", { name: "Signed in", exact: true }).waitFor()
    // It works, but its pages use two more websites. The owner adds one and leaves the ads out.
    await phone.locator("#login-allow label").filter({ hasText: "static.example.test" }).tap()
    await capture("other-websites")
    await tap("Add the ticked ones and check again")
    await phone.getByRole("heading", { name: "Signing in once to check" }).waitFor()
    await phone.getByRole("heading", { name: "Signed in", exact: true }).waitFor()
    assert.deepEqual(await phone.locator("#login-allow label").allInnerTexts(), ["ads.example.test"])
    await tap("Continue")
    await phone.getByText("Who can ask for it?").waitFor()
    await phone.getByRole("button", { name: "main", exact: true }).tap()
    await phone.getByRole("button", { name: /main\s*Can ask/ }).waitFor()
    await tap("Done")
    const item = phone.locator(".item").filter({ hasText: "Example Shop" })
    await item.filter({ hasText: "Working" }).filter({ hasText: "shop.example.test · reader@example.test" }).waitFor()
    await item.getByText("Its pages also use 1 other website").waitFor()
    await capture("vault")

    // The agent asks. The card names the website, the account and what the browser may do.
    const gateway = { authorization: "Bearer " + token, origin: "", "x-pirlo-agent": "main", "x-pirlo-session": randomBytes(32).toString("hex") }
    const cells = await call(WORKER, "/v1/access", undefined, gateway)
    const [view, use] = ["view", "use"].map(op => cells.find(c => c.operation === op && c.browser))
    assert.deepEqual([view.service, view.mode, view.seconds, use.mode], ["Example Shop", "ask", 300, "first"])
    const ask = (cell, id) => call(WORKER, "/v1/grants", { resource: cell.resource, operation: cell.operation, purpose: "Find my last order",
      seconds: 300 }, { ...gateway, "x-pirlo-call": id })
    const read = await ask(view, "call-1")
    await phone.goto(PHONE + "/console/#grant/" + read.id)
    const card = phone.locator("#grant-" + read.id)
    await card.getByText("View pages · Example Shop").waitFor()
    assert.match(await card.innerText(), /Website: shop\.example\.test[\s\S]*Signed in as: reader@example\.test[\s\S]*Sending forms is blocked/)
    await capture("request-view")
    await card.getByText("See details").tap()
    assert.match(await card.innerText(), /only to id\.example\.test, while Pirlo signs in\. The agent never has it/)
    assert.match(await card.innerText(), /may accept it until it ends there/)
    await card.getByText("Technical details").tap()
    await capture("request-details")

    // The card fails closed: any policy that says something else than the login hides it and its Approve button.
    const wrong = await phone.evaluate(id => {
      const g = data.grants.find(x => x.id === id)
      const [name] = Object.keys(g.scope.policy.network_policies)
      const after = s => s.policy.network_policies[name].endpoints, during = s => s.web.policy.network_policies[name].endpoints
      const changes = [
        s => { after(s)[0].credential_binding = { provider: name } }, s => { after(s)[0].request_body_credential_rewrite = true },
        s => { after(s).push({ ...after(s)[0], host: "evil.example.test" }) }, s => { after(s)[0].host = "evil.example.test" },
        s => { after(s)[0].port = 8443 }, s => { after(s)[1].rules = [{ allow: { method: "DELETE", path: "/**" } }] },
        s => { after(s)[0].rules[0].allow.path = "/orders" }, s => { after(s)[0].enforcement = "audit" },
        s => { during(s)[0].credential_binding = { provider: name } }, s => { during(s).pop() },
        s => { for (const e of during(s)) delete e.credential_binding }, s => { s.web.passwordHosts = ["evil.example.test"] },
        s => { s.web.title = "Something else" }, s => { s.web.start = "https://evil.example.test/" }, s => { s.web.user = "" },
        s => { s.policy.network_policies.more = s.policy.network_policies[name] }, s => { delete s.web },
      ]
      const shown = changes.map(change => { const copy = structuredClone(g); change(copy.scope); return !!scopeView(copy) })
      return { real: !!scopeView(g), shown }
    }, read.id)
    assert.equal(wrong.real, true)
    assert.deepEqual(wrong.shown.filter(Boolean), [], "a changed policy is still shown: " + wrong.shown)

    await card.getByRole("button", { name: "Approve" }).tap()
    await phone.goto(PHONE + "/console/#grant/" + read.id)
    const setup = phone.locator("#grant-" + read.id)
    await setup.locator(".waiting").filter({ hasText: "Signing in to the website" }).waitFor()
    await capture("grant-signin")
    await setup.locator(".waiting").filter({ hasText: "Detaching the password with OpenShell" }).waitFor()
    await setup.locator(".pill").filter({ hasText: "Active" }).waitFor()

    // Using the account is a separate, plainer warning.
    const act = await ask(use, "call-2")
    await phone.goto(PHONE + "/console/#grant/" + act.id)
    const second = phone.locator("#grant-" + act.id)
    await second.getByText("anything this account can do on the site").waitFor()
    await second.getByText(/First request/).waitFor()
    assert.equal(await second.locator(".glyph svg.write").count(), 1)
    await capture("request-use")
    await second.getByRole("button", { name: "Deny" }).tap()
    await phone.locator("#grant-" + act.id + ".request").waitFor({ state: "detached" })
    await phone.waitForFunction(() => !busy)

    // A login in use cannot change; afterwards, an edit is checked again.
    await call(WORKER, "/v1/grants/" + read.id + "/release", {}, gateway)
    await phone.goto(PHONE + "/console/#vault")
    await item.getByRole("button", { name: "Edit" }).tap()
    await phone.getByRole("heading", { name: "Edit this login" }).waitFor()
    await capture("edit")
    assert.equal(await phone.locator("#login-signin").inputValue(), "")
    assert.equal(await phone.locator("#login-password").count(), 0)
    await phone.locator("#login-user").fill("other@example.test")
    await phone.locator("#login-hosts").fill("shop.example.test\nid.example.test\nhttps://static.example.test/x\nads.example.test")
    await tap("Save and check")
    await phone.getByRole("heading", { name: "Signing in once to check" }).waitFor()
    // Nothing is missing any more, so the flow moves straight on.
    await phone.getByText("Who can ask for it?").waitFor()
    await phone.getByRole("button", { name: "Done" }).or(phone.getByRole("button", { name: "Skip" })).tap()
    await item.filter({ hasText: "other@example.test" }).waitFor()
    const { vault } = await call(PHONE, "/v1/console")
    assert.deepEqual(vault.items.find(i => i.web).web, { title: "Example Shop", start: "https://shop.example.test/orders",
      signin: "https://shop.example.test/orders", user: "other@example.test",
      hosts: ["shop.example.test", "id.example.test", "static.example.test", "ads.example.test"], passwordHosts: ["id.example.test"] })
    await item.getByRole("button", { name: "Remove" }).tap()
    await phone.getByText("Remove this login?").waitFor()
    await phone.locator("#confirm").tap()
    await item.waitFor({ state: "detached" })

    for (const secret of [PASSWORD, WRONG]) {
      assert.ok(!seen.some(body => body.includes(secret)), "a password came back in a response")
      assert.ok(!(await phone.content()).includes(secret), "a password is on the page")
    }
    assert.deepEqual(errors, [])
    console.log("Phone website login: added, corrected, checked, approved, edited and removed.")
  } catch (error) {
    const page = browser?.contexts().flatMap(c => c.pages())[0]
    if (page) {
      await page.screenshot({ path: "artifacts/login-failure.png", scale: "css", fullPage: true }).catch(() => {})
      console.error((await page.locator("main").innerText().catch(() => "")).slice(0, 1500))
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
