import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"

const assets = new Map([
  ["index.html", "text/html; charset=utf-8"],
  ["console.css", "text/css; charset=utf-8"],
  ["console.js", "text/javascript; charset=utf-8"],
  ["assets/seal.webp", "image/webp"],
  ["assets/dm-sans.woff2", "font/woff2"],
  // The installable app: its manifest, home-screen icons and the service worker that shows alerts.
  ["manifest.webmanifest", "application/manifest+json"],
  ["sw.js", "text/javascript; charset=utf-8"],
  ["assets/icon-180.png", "image/png"],
  ["assets/icon-192.png", "image/png"],
  ["assets/icon-512.png", "image/png"],
])

// A stamp of the console code this server serves. A page left open across an update sees it change
// and reloads, so the owner never decides with code older than the controller.
export const consoleBuild = createHash("sha256")
  .update(["index.html", "console.js", "console.css", "sw.js"].map(f => readFileSync(new URL("../console/" + f, import.meta.url))).join("\0"))
  .digest("hex").slice(0, 12)

function send(res: ServerResponse, asset: string, type: string, contents?: Buffer | string) {
  res.setHeader("Content-Type", type)
  res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.end(contents ?? readFileSync(new URL("../console/" + asset, import.meta.url)))
}

// The desktop key page: its own page, script and the console's styles. Nothing else is served there.
const dropAssets = new Map([
  ["/", ["drop.html", "text/html; charset=utf-8"]],
  ["/drop.js", ["drop.js", "text/javascript; charset=utf-8"]],
  ["/console.css", ["console.css", "text/css; charset=utf-8"]],
  ["/assets/seal.webp", ["assets/seal.webp", "image/webp"]],
  ["/assets/dm-sans.woff2", ["assets/dm-sans.woff2", "font/woff2"]],
])

export function serveDrop(req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "GET") return false
  const found = dropAssets.get(req.url ?? "")
  if (!found) return false
  send(res, found[0], found[1])
  return true
}

// Serve the public shell only. The API authenticates every read and decision.
export function serveConsole(req: IncomingMessage, res: ServerResponse, verified = false) {
  if (req.method !== "GET") return false
  if (req.url === "/" || req.url === "/console") {
    res.writeHead(302, { Location: "/console/" }).end()
    return true
  }
  if (!req.url?.startsWith("/console/")) return false
  const asset = req.url.slice("/console/".length) || "index.html"
  const type = assets.get(asset)
  if (!type) {
    res.writeHead(404).end()
    return true
  }
  const contents = readFileSync(new URL("../console/" + asset, import.meta.url))
  send(res, asset, type, verified && asset === "index.html"
    ? contents.toString().replace('<html lang="en">', '<html lang="en" data-owner="serve">')
    : contents)
  return true
}
