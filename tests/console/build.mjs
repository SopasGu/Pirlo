import { readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { catalog, scope, service } from "../../controller/catalog.ts"

mkdirSync("artifacts", { recursive: true })
const read = path => readFileSync("console/" + path,"utf8")
const mime = { woff2: "font/woff2", webp: "image/webp", svg: "image/svg+xml" }
const styles = read("console.css").replace(/url\((assets\/[a-z.-]+[0-9]?)\)/g, (_,file) => {
  const encoded = readFileSync("console/" + file).toString("base64")
  return "url(data:" + mime[file.split(".").at(-1)] + ";base64," + encoded + ")"
})
const scripts = [
  "const sampleCatalog = " + JSON.stringify(catalog),
  "const sampleService = " + JSON.stringify(service.title),
  // The same validated scopes the controller saves on each grant, for every configured operation.
  "const sampleScopes = " + JSON.stringify(Object.fromEntries(Object.keys(catalog).map(op => [op, scope(op)]))),
  readFileSync("tests/console/sample.js","utf8"), read("console.js"),
].join("\n")
const licenses = read("assets/dmsans-OFL.txt")
const html = read("index.html").replace('<link rel="stylesheet" href="console.css">', () => "<style>" + styles + "</style>")
  .replace('<script defer src="console.js"></script>', "")
  .replace("</body>", () => "<script>" + scripts + "</script>\n</body>") + "\n<!-- " + licenses + " -->"
writeFileSync("artifacts/Pirlo-preview.html", html)
