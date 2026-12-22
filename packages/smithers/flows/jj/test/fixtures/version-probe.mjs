// Standalone jj fixture. Resolve data beside the selected executable even
// when NodeJj runs a command in a different repository or with an empty PATH.
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const file = (name) => join(dirname(process.execPath), name)
if (process.argv[2] === "--version") {
  appendFileSync(file("probes"), "probe\n")
  if (existsSync(file("hold"))) {
    writeFileSync(file("pid.tmp"), String(process.pid))
    renameSync(file("pid.tmp"), file("pid"))
    // Only cancellation or the startup deadline should end this invocation.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)
  }
  process.stdout.write(readFileSync(file("version")))
} else {
  appendFileSync(file("operations"), "operation\n")
  process.stdout.write(existsSync(file("output")) ? readFileSync(file("output")) : "ok\n")
}
