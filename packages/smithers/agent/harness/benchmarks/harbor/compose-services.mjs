// Use the workspace's pinned YAML parser when the host Python has no PyYAML.
// Compose content arrives on stdin. Only service names cross back to Python.
import { readFileSync } from "node:fs"
import { parse } from "yaml"

const document = parse(readFileSync(0, "utf8"), { mapAsMap: true, merge: true, prettyErrors: false })
const services = document?.get("services") ?? new Map()
if (!(services instanceof Map) || [...services.keys()].some((name) => typeof name !== "string")) {
  throw new Error("Expected a Compose services mapping with string keys")
}
process.stdout.write(JSON.stringify([...services.keys()]))
