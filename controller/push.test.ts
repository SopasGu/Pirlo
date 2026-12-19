import assert from "node:assert/strict"
import { test } from "node:test"
import { createDecipheriv, createECDH, createPublicKey, hkdfSync, verify } from "node:crypto"
import { Failure, Store } from "./store.ts"
import { Push, encrypt, pushEndpoint } from "./push.ts"

const u = (s: string) => Buffer.from(s, "base64url")
const rejected = (status: number) => (err: unknown) => err instanceof Failure && err.status === status

test("alerts are encrypted exactly as RFC 8291's worked example", () => {
  const sender = createECDH("prime256v1")
  sender.setPrivateKey(u("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"))
  const body = encrypt(Buffer.from("When I grow up, I want to be a watermelon"),
    u("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
    u("BTBZMqHH6r4Tts7J_aSIgg"), u("DGv6ra1nlYgDCS1FRnbzlw"), sender)
  assert.equal(body.toString("base64url"), "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN")
})

// What a browser does with an alert: decrypt it with its own key and auth secret.
function open(body: Buffer, device: ReturnType<typeof createECDH>, auth: Buffer) {
  const salt = body.subarray(0, 16), keyLength = body[20], sender = body.subarray(21, 21 + keyLength)
  const shared = device.computeSecret(sender)
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), device.getPublicKey(), sender])
  const ikm = Buffer.from(hkdfSync("sha256", shared, auth, info, 32))
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16))
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12))
  const sealed = body.subarray(21 + keyLength)
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce)
  decipher.setAuthTag(sealed.subarray(-16))
  const plain = Buffer.concat([decipher.update(sealed.subarray(0, -16)), decipher.final()])
  assert.equal(plain.at(-1), 2)
  return JSON.parse(plain.subarray(0, -1).toString())
}

function device(endpoint = "https://web.push.apple.com/QGuQyavXutnMaoNnhvFR") {
  const keys = createECDH("prime256v1")
  keys.generateKeys()
  const auth = Buffer.alloc(16, 7)
  return { keys, auth, subscription: { endpoint, keys: { p256dh: keys.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } } }
}

test("only the known push services can be subscribed, so the controller never posts elsewhere", () => {
  for (const ok of ["https://web.push.apple.com/x", "https://fcm.googleapis.com/fcm/send/x",
    "https://updates.push.services.mozilla.com/wpush/v2/x", "https://wns2-par02p.notify.windows.com/w/?token=x"])
    assert.equal(pushEndpoint(ok), ok)
  for (const bad of ["http://web.push.apple.com/x", "https://192.168.1.1/x", "https://web.push.apple.com.evil.test/x",
    "https://web.push.apple.com:8443/x", "https://user@web.push.apple.com/x", "https://localhost/x", "not a url", 7])
    assert.throws(() => pushEndpoint(bad), rejected(400))
})

test("a device subscribes once, gets an encrypted alert signed by Pirlo, and is forgotten when gone", async () => {
  const sent: { url: string, headers: Record<string, string>, body: Buffer }[] = []
  let status = 201
  const push = new Push(new Store(":memory:"), () => 1_800_000_000_000,
    async (url, init) => { sent.push({ url, headers: init.headers, body: Buffer.from(init.body) }); return { status } })
  const phone = device()
  assert.deepEqual(push.subscribe(phone.subscription), { publicKey: push.publicKey, devices: 1, thisDevice: true })
  assert.equal(push.subscribe(phone.subscription).devices, 1, "the same device again is one device")
  for (const bad of [{}, { ...phone.subscription, extra: 1 }, { ...phone.subscription, keys: { ...phone.subscription.keys, auth: "x" } },
    { ...phone.subscription, keys: { p256dh: "BAAA", auth: phone.subscription.keys.auth } }])
    assert.throws(() => push.subscribe(bad), rejected(400))

  await push.send({ title: "main is asking", body: "View cameras · UniFi Protect", url: "/console/#grant/1", tag: "1" })
  const [alert] = sent
  assert.equal(alert.url, phone.subscription.endpoint)
  assert.equal(alert.headers["Content-Encoding"], "aes128gcm")
  assert.equal(alert.headers.TTL, "120")
  assert.deepEqual(open(alert.body, phone.keys, phone.auth),
    { title: "main is asking", body: "View cameras · UniFi Protect", url: "/console/#grant/1", tag: "1" })
  assert.ok(!alert.body.includes(Buffer.from("View cameras")), "the push service sees only ciphertext")

  // VAPID: signed with Pirlo's key, for this push service, expiring within a day.
  const [, token, key] = /^vapid t=([^,]+), k=(.+)$/.exec(alert.headers.Authorization)!
  assert.equal(key, push.publicKey)
  const [head, claims, signature] = token.split(".")
  const point = u(key)
  const publicKey = createPublicKey({ format: "jwk", key: { kty: "EC", crv: "P-256",
    x: point.subarray(1, 33).toString("base64url"), y: point.subarray(33).toString("base64url") } })
  assert.ok(verify("sha256", Buffer.from(head + "." + claims), { key: publicKey, dsaEncoding: "ieee-p1363" }, u(signature)))
  const body = JSON.parse(u(claims).toString())
  assert.equal(body.aud, "https://web.push.apple.com")
  assert.ok(body.exp > 1_800_000_000 && body.exp <= 1_800_000_000 + 86_400)
  assert.match(body.sub, /^(mailto:|https:)/)

  // The push service says the device is gone: it is forgotten.
  status = 410
  await push.send({ title: "t", body: "b", url: "/console/", tag: "2" })
  assert.equal(push.view().devices, 0)
  assert.equal(push.unsubscribe({ endpoint: phone.subscription.endpoint }).thisDevice, false)
})

test("Pirlo keeps one signing key across restarts and caps the number of devices", () => {
  const store = new Store(":memory:")
  const first = new Push(store, Date.now, async () => ({ status: 201 }))
  assert.equal(new Push(store, Date.now, async () => ({ status: 201 })).publicKey, first.publicKey)
  for (let i = 0; i < 10; i++) first.subscribe(device("https://fcm.googleapis.com/fcm/send/" + i).subscription)
  assert.throws(() => first.subscribe(device("https://fcm.googleapis.com/fcm/send/11").subscription), rejected(409))
})
