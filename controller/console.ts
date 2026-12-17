import { readFileSync } from "node:fs"
import type { IncomingMessage, ServerResponse } from "node:http"

const assets = new Map([
  ["index.html", "text/html; charset=utf-8"],
  ["console.css", "text/css; charset=utf-8"],
  ["console.js", "text/javascript; charset=utf-8"],
  ["assets/seal.webp", "image/webp"],
  ["assets/desk.webp", "image/webp"],
  ["assets/grain.svg", "image/svg+xml"],
  ["assets/dm-sans.woff2", "font/woff2"],
  ["assets/eb-garamond.woff2", "font/woff2"],
  ["assets/cinzel.woff2", "font/woff2"],
])

// Serve the public shell only. The API authenticates every read and decision.
export function serveConsole(req: IncomingMessage, res: ServerResponse) {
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
  res.setHeader("Content-Type", type)
  res.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'")
  res.setHeader("Referrer-Policy", "no-referrer")
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.end(readFileSync(new URL("../console/" + asset, import.meta.url)))
  return true
}
