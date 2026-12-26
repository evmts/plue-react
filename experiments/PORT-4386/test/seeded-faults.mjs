/** Runs each named test clean, where it must pass, and with its fault planted, where it must fail. */
import { spawnSync } from "node:child_process"
import { fileURLToPath } from "node:url"
import { faults } from "./faults.mjs"

const cwd = fileURLToPath(new URL("..", import.meta.url))
const run = (pattern, fault) =>
  spawnSync(process.execPath, [
    "--import",
    "./register.mjs",
    "--test",
    "--test-force-exit",
    `--test-name-pattern=${pattern}`,
    "test/exactly-once.test.ts",
    "test/contract.test.ts"
  ], { cwd, env: { ...process.env, PORT_4386_FAULT: fault }, encoding: "utf8", timeout: 120_000 })

const passes = ({ status, stdout }) => status === 0 && /^ℹ pass [1-9]/m.test(stdout)
const clean = new Map()
let missed = 0
for (const [name, { caughtBy }] of Object.entries(faults)) {
  if (!clean.has(caughtBy)) clean.set(caughtBy, passes(run(caughtBy, "")))
  const faulty = run(caughtBy, name)
  const why = faulty.signal
    ? "timed out"
    : /^ {2}(?:\w*Error.*?: )(.*)$/m.exec(faulty.stdout)?.[1] ?? `exit ${faulty.status}`
  const caught = clean.get(caughtBy) && !passes(faulty)
  if (!caught) missed += 1
  const before = clean.get(caughtBy) ? "pass" : "FAIL"
  console.log(`${caught ? "caught" : "MISSED"}  ${name}  by "${caughtBy}" (clean: ${before}): ${why}`)
}
console.log(`${Object.keys(faults).length - missed} of ${Object.keys(faults).length} faults caught`)
process.exitCode = missed === 0 ? 0 : 1
