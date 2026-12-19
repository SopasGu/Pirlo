import { start } from "./app.ts"
import { OpenShell } from "./openshell.ts"

await start(process.env, new OpenShell())
