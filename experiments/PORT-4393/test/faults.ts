/**
 * Puts one mistake at a time into a copy of the source and runs the tests on
 * it. A mistake the tests do not notice fails this script. Some mistakes make a
 * test run for ever, which its time limit ends and counts as noticed.
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

const faults: ReadonlyArray<readonly [what: string, file: string, from: string, to: string]> = [
  ["a deadline fires at its last instant", "Engine.ts", "timer.at < watermark", "timer.at <= watermark"],
  ["a deadline goes before an event of the same instant", "Engine.ts", "event.at <= timer.at", "event.at < timer.at"],
  ["deadlines do not wait after an outage", "Engine.ts", "if (this.now >= this.holdUntil) this", "this"],
  [
    "what is due waits for the next event",
    "Engine.ts",
    "    this.advance(now)\n    // A sender",
    "    this.now = now\n    // A sender"
  ],
  ["cells expire one millisecond early", "Engine.ts", "unit.matcher.reach + 1", "unit.matcher.reach"],
  ["the allowance for late events is ignored", "Engine.ts", "this.now) - lane.lateness", "this.now)"],
  ["a full window is not a burst", "Matcher.ts", "first.at >= mark.at - within", "first.at > mark.at - within"],
  ["a burst fires on every event", "Matcher.ts", "if (hot && !cell.hot)", "if (hot)"],
  [
    "an answer also answers what came after it",
    "Matcher.ts",
    "cell.waiting.splice(0, position(cell.waiting, mark))",
    "cell.waiting.length = 0"
  ],
  [
    "one event stands for two steps",
    "Matcher.ts",
    "for (let step = last; step >= 0; step--)",
    "for (let step = 0; step <= last; step++)"
  ],
  ["a set survives the event that undoes it", "Matcher.ts", "latest[member] = undefined\n", "\n"],
  ["a missed boundary is not reported", "Matcher.ts", "if (seen < boundary)", "if (seen < boundary - within)"],
  ["a repeated delivery counts twice", "Host.ts", "if (changes === 0) continue", ""],
  ["a restart forgets", "Host.ts", "this.log(last.clock - reach(situations, next))", "this.log(last.clock)"],
  [
    "a failed commit leaves memory ahead of the log",
    "Host.ts",
    "      this.engine = this.rebuild()\n      throw",
    "      throw"
  ],
  [
    "a start made on time alone is not logged",
    "Host.ts",
    "this.append.run(now, this.engine.clock(), \"tick\", null, null, null, null, null)\n    })\n  }\n\n  /** When",
    "})\n  }\n\n  /** When"
  ]
]

const only = process.argv[2]
const home = fileURLToPath(new URL("..", import.meta.url))
let survived = 0
for (const [index, [what, file, from, to]] of faults.entries()) {
  if (only !== undefined && Number(only) !== index) continue
  const copy = mkdtempSync(join(tmpdir(), "situations-fault-"))
  for (const name of ["src", "test", "package.json"]) cpSync(join(home, name), join(copy, name), { recursive: true })
  const path = join(copy, "src", file)
  const source = readFileSync(path, "utf8")
  if (source.split(from).length !== 2) throw new Error(`"${what}" does not name one place in ${file}`)
  writeFileSync(path, source.replace(from, () => to))
  let by: string | undefined
  for (const name of ["Situation", "Engine", "Host"]) {
    // Not `node --test`: a run that never ends must be one process, to be stopped.
    const run = spawnSync(process.execPath, [join(copy, "test", `${name}.test.ts`)], {
      encoding: "utf8",
      env: { ...process.env, CASES: "500", CRASH_CASES: "60" },
      timeout: 30_000,
      killSignal: "SIGKILL"
    })
    if (run.status === 0) continue
    by = run.status === null ? `${name}.test.ts, which never ends` : /^\s+✖ (.+) \(\d/m.exec(run.stdout)?.[1] ?? name
    if (only !== undefined) {
      console.log(run.stdout.split("\n").filter((line) => /^ℹ (tests|pass|fail)|^\s*✖/.test(line)).join("\n"))
    }
    break
  }
  if (by === undefined) survived++
  console.log(by === undefined ? `NOT NOTICED  ${what}` : `noticed  ${what}\n         by: ${by}`)
}
console.log(`${survived} not noticed`)
process.exitCode = survived === 0 ? 0 : 1
