// Standalone trial only. Obtain the actual plugin declarations without calling
// any of the registered functions. Integration uses OpenClaw's own tools array.
import plugin from "../../openclaw/index.js"

const tools = []
plugin.register({
  on() {},
  registerTool(factory) {
    const {name, description, parameters} = factory({agentId: "front"})
    tools.push({type: "function", function: {name, description, parameters}})
  },
})
process.stdout.write(JSON.stringify(tools))
