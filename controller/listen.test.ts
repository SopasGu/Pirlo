import test from "node:test"
import assert from "node:assert/strict"
import { tailnetAddress } from "./listen.ts"

test("the worker API listens on loopback only unless one tailnet address is given", () => {
  assert.equal(tailnetAddress({}), undefined)
  assert.equal(tailnetAddress({ PIRLO_LISTEN: "100.64.0.1" }), "100.64.0.1")
  assert.equal(tailnetAddress({ PIRLO_LISTEN: "100.127.255.254" }), "100.127.255.254")
  for (const bad of ["", "0.0.0.0", "127.0.0.1", "192.168.1.2", "100.63.255.255", "100.128.0.1",
                     "100.064.0.1", "100.64.0.1 ", "100.64.0.1,100.64.0.2", "::", "fd7a:115c:a1e0::1"])
    assert.throws(() => tailnetAddress({ PIRLO_LISTEN: bad }), /tailnet IPv4/, bad)
})
