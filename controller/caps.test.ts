import assert from "node:assert/strict"
import { test } from "node:test"
import { caps, createArgs } from "./openshell.ts"

test("every sandbox is created with a processor and memory cap, larger memory only for a website login's browser", () => {
  assert.deepEqual(createArgs("p-1", { image: "python@sha256:1" }, "/tmp/policy"), ["sandbox", "create", "--name", "p-1",
    "--from", "python@sha256:1", "--policy", "/tmp/policy", "--cpu", "1", "--memory", "512Mi",
    "--no-auto-providers", "--detach", "--", "sleep", "600"])
  const web = createArgs("p-2", { image: "browser@sha256:2", web: {} }, "/tmp/policy")
  assert.deepEqual(web.slice(web.indexOf("--cpu"), web.indexOf("--no-auto-providers")), ["--cpu", "1", "--memory", "2Gi"])
  assert.equal(web.at(-1), "1200")
  // Docker refuses a limit above the machine's processors, so only 1 works on every machine.
  assert.deepEqual([caps(false).cpu, caps(true).cpu], ["1", "1"])
})
