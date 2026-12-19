import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, chmodSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { dropConfig, ownerConfig, verifyOwner } from "./owner.ts"
import { Failure } from "./store.ts"

const origin = "https://control.example.test"
const login = "owner@example.test"
const config = { origin, host: new URL(origin).host, login, socket: "/run/pirlo/owner.sock" }

test("Serve requires an explicit trusted origin, login and private socket with no bearer fallback", t => {
  const dir = mkdtempSync(join(tmpdir(), "pirlo-owner-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const socket = join(dir, "owner.sock")
  const env = { PIRLO_OWNER_SOCKET: socket, PIRLO_OWNER_LOGIN: login, PIRLO_OWNER_ORIGIN: origin }
  assert.deepEqual(ownerConfig(env), { ...config, socket })
  assert.equal(ownerConfig({ PIRLO_OWNER_TOKEN: "local" }), undefined)
  for (const override of [
    { PIRLO_OWNER_TOKEN: "local" }, { PIRLO_OWNER_LOGIN: "" }, { PIRLO_OWNER_LOGIN: login + ",other" },
    { PIRLO_OWNER_SOCKET: undefined }, { PIRLO_OWNER_ORIGIN: "http://control.example.test" },
    { PIRLO_OWNER_ORIGIN: origin + "/path" }, { PIRLO_OWNER_ORIGIN: undefined },
  ]) assert.throws(() => ownerConfig({ ...env, ...override }))
  chmodSync(dir, 0o755)
  assert.throws(() => ownerConfig(env))
})

test("Serve verifies each request and rejects ambiguous identity and cross-origin decisions", () => {
  const valid = {
    host: ["localhost"], "x-forwarded-host": [config.host], "x-forwarded-proto": ["https"],
    "tailscale-user-login": [login], "x-pirlo-console": ["1"],
    origin: [origin], "sec-fetch-site": ["same-origin"],
  }
  const verify = (override: Record<string, string[] | undefined>, method = "POST", url = "/v1/grants/id/decision") =>
    verifyOwner({ method, url, headersDistinct: { ...valid, ...override } }, config)
  verify({})
  verify({ origin: undefined }, "GET", "/v1/console")
  verify({ origin: undefined, "x-pirlo-console": undefined, "sec-fetch-site": ["cross-site"] }, "GET", "/console/")
  for (const bad of [
    { origin: undefined }, { origin: ["null"] }, { origin: ["https://other.example.test"] },
    { origin: [origin, origin] }, { host: ["other.example.test"] }, { "x-pirlo-console": undefined },
    { "x-forwarded-host": ["other.example.test"] }, { "x-forwarded-proto": ["http"] },
    { authorization: ["Bearer other"] }, { "sec-fetch-site": ["same-site"] },
    { "tailscale-user-login": [login, login] }, { "tailscale-user-login": ["someone@example.test"] },
    { "tailscale-user-login": undefined },
  ]) assert.throws(() => verify(bad), e => e instanceof Failure && e.status === 403)
})

test("The desktop key page needs the Serve owner setup and its own origin and socket", t => {
  const dir = mkdtempSync(join(tmpdir(), "pirlo-drop-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const owner = { ...config, socket: join(dir, "owner.sock") }
  const env = { PIRLO_DROP_SOCKET: join(dir, "drop.sock"), PIRLO_DROP_ORIGIN: origin + ":8443" }
  assert.deepEqual(dropConfig(env, owner),
    { origin: origin + ":8443", host: new URL(origin).host + ":8443", socket: env.PIRLO_DROP_SOCKET, login })
  assert.equal(dropConfig({}, owner), undefined)
  for (const override of [
    { PIRLO_DROP_SOCKET: undefined }, { PIRLO_DROP_ORIGIN: undefined }, { PIRLO_DROP_ORIGIN: origin },
    { PIRLO_DROP_SOCKET: owner.socket }, { PIRLO_DROP_ORIGIN: "http://control.example.test:8443" },
  ]) assert.throws(() => dropConfig({ ...env, ...override }, owner))
  // Without the owner's Serve login there is no one to check the page against.
  assert.throws(() => dropConfig(env))
})
