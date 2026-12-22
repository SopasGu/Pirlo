// The real OpenClaw plugin against the lab's controller: one agent, one website login. It pairs, lists
// what it may request, and runs once with pirlo_run while the lab approves as the owner.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { paired } from "../../openclaw/paired.js"

const [pairingCode, code] = process.argv.slice(2)
const tools = {}, services = [], links = []
const logger = { warn: text => console.error(text), info() {} }
const config = { mode: "paired", pairingCode, gatewayName: "lab-openclaw" }
paired({ pluginConfig: config, logger, on() {}, registerService: s => services.push(s),
  registerTool: (factory, { name }) => { tools[name] = factory } },
{ base: "http://127.0.0.1:18767", ownerOrigin: "https://owner.example.test", config,
  execute: async (_bin, args) => { links.push(JSON.parse(args[4]).message) } })
const folder = name => mkdtempSync(join(tmpdir(), name))
await services[0].start({ config: { agents: { entries: { shopper: {} } } }, stateDir: folder("pirlo-state-"), logger })
const tool = name => tools[name]({ agentId: "shopper", sessionKey: "agent:shopper:main", workspaceDir: folder("pirlo-work-") })
const { access } = (await tool("pirlo_list_access").execute("list", {})).details
const site = access.find(a => a.browser && a.operation === "view")
const ran = (await tool("pirlo_run").execute("run", { resource: site.resource, operation: site.operation,
  purpose: "Read the order list", code })).details
console.log("RESULT " + JSON.stringify({ site, ran, links }))
