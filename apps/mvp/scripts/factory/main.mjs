import { createInterface } from "node:readline"
import { randomUUID } from "node:crypto"
import { exportStack, tree, feed } from "./output.mjs"
import { service } from "./service.mjs"

const args = process.argv.slice(2)
const option = (name) => {
  const i = args.indexOf(name)
  if (i < 0) return
  const value = args[i + 1]
  if (!value) throw new Error("Missing " + name)
  args.splice(i, 2)
  return value
}
const cwd = option("--repo") ?? process.cwd()
const stack = option("--stack")
const port = option("--port")
const [verb, ...rest] = args
const print = (value) => console.log(JSON.stringify(value, null, 2))
async function main() {
  if (!verb || verb === "--help") {
    console.log(`Smithers Factory
  serve [--port 4147]             Open the review workspace
  mcp                             Serve JSON-RPC on stdio
  browse [PATH]                   Browse tracked files at HEAD
  find TEXT                       Find a tracked path
  status                          Inspect the current stack
  build                           Generate and check this edition
  export DIRECTORY                Write accepted files and evidence
  tree                            Compose the accepted Git tree
  feed                            Print a maintainer feed document
  run REQUEST                     Inspect the pinned recipe and artifacts
  factory/changes                 Query the application catalog
  factory/amend --id ID --rev N --spec RECIPE
  factory/create --id ID --title TITLE --output FILE --spec RECIPE
  factory/rebuild --edition EDITION --request KEY
  --repo PATH                     Use a different local Git checkout
  --stack PATH                    Seed a new store from a reviewed manifest`)
    return
  }
  const app = service(cwd, stack)
  try {
    if (verb === "serve") {
      const { serve } = await import("./server.mjs")
      await serve(app, Number(port ?? 4147))
    } else if (verb === "mcp") {
      const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
      for await (const line of input) {
        if (!line.trim()) continue
        const response = await app.rpc(line)
        if (response !== undefined) process.stdout.write(response + "\n")
      }
    } else if (verb === "status") print(app.state())
    else if (verb === "browse") print(app.repo.browse(rest[0]))
    else if (verb === "find") print(app.repo.browse("", undefined, rest[0] ?? ""))
    else if (verb === "export") print(exportStack(app, rest[0]))
    else if (verb === "tree") print(tree(app))
    else if (verb === "feed") print(feed(app))
    else if (verb === "run") print(app.details(rest[0]))
    else if (verb === "build") {
      const request = randomUUID()
      const edition = app.snapshot().edition
      const res = await app.cli(["factory/rebuild", "--edition", edition, "--request", request])
      if (res.exitCode !== 0) throw new Error(res.stderr)
      await app.wait()
      const done = app.state().runs.find((r) => r.request === request)
      print(done)
      if (done?.state !== "Passed") process.exitCode = 1
    } else {
      const res = await app.cli(args)
      if (res.stdout) process.stdout.write(res.stdout + "\n")
      if (res.stderr) process.stderr.write(res.stderr + "\n")
      process.exitCode = res.exitCode
    }
  } finally {
    await app.wait()
    app.close()
  }
}
main().catch((e) => {
  console.error(e.detail ?? e.message)
  process.exitCode = 1
})
