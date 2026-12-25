/** Restores `argv[3]` in the checkout `argv[2]`, through the wasm engine if `argv[4]` says so. Made to be killed. */
import { make } from "../bench/WasmOnNode.ts"
import { open, run } from "./support.ts"

const [root, revision, engine] = process.argv.slice(2) as [string, string, string?]
await run((engine === "wasm" ? make(root) : open(root)).restore(revision))
