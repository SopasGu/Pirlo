import { createHash } from "node:crypto"

export const image = "python:3.12-slim@sha256:5b5fe805d367f8f5a359ded6ab2652b7f9a206453ee6ee789c0045ba6ec15016"
export const binary = "/usr/local/bin/python3.12"
const base = "/proxy/protect/integration/v1/cameras"
// What a worker's code needs to reach the service. The key itself never leaves OpenShell.
export const service = {
  url: "https://host.openshell.internal:18766", header: "X-API-Key", reference: "PROTECT_API_KEY",
}
export const catalog = {
  status: {
    description: "Read the simulated camera inventory and status repeatedly.",
    routes: [{ method: "GET", path: base }],
  },
  front: {
    description: "Move to preset 1 and read current snapshots repeatedly, in any order. The view can change.",
    routes: [
      { method: "POST", path: base + "/demo/ptz/goto/1" },
      { method: "GET", path: base + "/demo/snapshot" },
    ],
  },
}
export type Operation = keyof typeof catalog

export function policy(operation: Operation, bound = true) {
  const endpoint = {
    host: "host.openshell.internal", port: 18766, protocol: "rest", enforcement: "enforce",
    rules: catalog[operation].routes.map(allow => ({ allow })),
    ...(bound ? { credential_binding: { provider: "camera" } } : {}),
  }
  const camera = { endpoints: [endpoint], binaries: [{ path: binary }] }
  return { version: 1, network_policies: { camera } }
}

export function scope(operation: Operation) {
  return {
    operation, description: catalog[operation].description, image,
    policy: policy(operation), profile: "pirlo-protect", header: "X-API-Key",
    output: "The agent's own Python code runs in this sandbox. It sees a placeholder, not the key. "
      + "Up to 4,000 characters of output return to the agent.",
    expiry: "Controller timer. Access may continue during an outage.",
  }
}

export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex")
}
