// Native child for the repository lock integration tests. The executable lives
// beside the case controls, while the operation runs in the selected workspace.
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const control = (name: string) => join(dirname(process.execPath), name)
const pause = new Int32Array(new SharedArrayBuffer(4))
const waitWhilePresent = (name: string) => {
  while (existsSync(name)) Atomics.wait(pause, 0, 0, 10)
}

if (process.argv[2] === "--version") {
  if (existsSync(control("version-gate"))) {
    writeFileSync(control("ready"), "")
    waitWhilePresent(control("version-gate"))
  }
  process.stdout.write("jj 0.39.0\n")
} else if (existsSync(control("observe-lock"))) {
  writeFileSync(control("cwd"), process.cwd())
  if (existsSync(readFileSync(control("observe-lock"), "utf8"))) writeFileSync(control("held"), "")
  else rmSync(control("held"), { force: true })
} else {
  appendFileSync("calls", process.argv.slice(2).join(" ") + "\n")
  writeFileSync("started", "")
  writeFileSync("child-pid.tmp", String(process.pid))
  renameSync("child-pid.tmp", "child-pid")
  waitWhilePresent("hold")
  // An empty diff and fixed operation and commit IDs keep every case deterministic.
  if (process.argv[2] !== "diff") process.stdout.write(process.argv[2] === "op" ? "0abc\n" : "0abc\nkkkk\n")
}
