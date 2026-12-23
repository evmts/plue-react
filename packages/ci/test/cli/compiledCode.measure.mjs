// What a start of a Node program costs with Node's compile cache turned off, as a Vitest worker under V8 coverage
// hands it on, and with a warm one, as `reusingCompiledCode` in repo.ts gives it:
//
//   node test/cli/compiledCode.measure.mjs ROUNDS ENTRY [ARGUMENT...]
//
// It runs in the current directory and prints the times as JSON. ENTRY runs 2 * ROUNDS + 2 times, so give it a
// command that changes nothing, as `inventory --json`. Both ways must exit and print alike.
import { spawnSync } from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const [count, ...command] = process.argv.slice(2)
const rounds = Number(count)
if (!Number.isInteger(rounds) || rounds < 1 || command.length === 0) {
  console.error("usage: node compiledCode.measure.mjs ROUNDS ENTRY [ARGUMENT...]")
  process.exit(2)
}

const cache = mkdtempSync(join(tmpdir(), "smithers-ci-measure-"))
try {
  const { NODE_DISABLE_COMPILE_CACHE: _disabled, NODE_V8_COVERAGE: _coverage, ...rest } = process.env
  const reused = { ...rest, NODE_COMPILE_CACHE: cache }
  const disabled = { ...reused, NODE_DISABLE_COMPILE_CACHE: "1" }
  const start = (env) => {
    const began = performance.now()
    const ran = spawnSync(process.execPath, command, { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 })
    const ms = performance.now() - began
    if (ran.error !== undefined) throw ran.error
    if (ran.status === null) throw new Error(`the program was ended by ${ran.signal}`)
    return { ms, status: ran.status, stdout: ran.stdout }
  }
  // One start of each is not counted: it fills the compile cache, and whatever else the program keeps.
  const expected = start(disabled)
  const times = { disabled: [], reused: [] }
  const take = (way, env, counted = true) => {
    const ran = start(env)
    if (ran.status !== expected.status || ran.stdout !== expected.stdout) {
      throw new Error(`a start with the compile cache ${way} exited or printed otherwise`)
    }
    if (counted) times[way].push(ran.ms)
  }
  take("reused", reused, false)
  for (let round = 0; round < rounds; round++) {
    // Each way goes first in turn, so neither has the quieter machine.
    const ways = [["disabled", disabled], ["reused", reused]]
    for (const [way, env] of round % 2 === 0 ? ways : ways.reverse()) take(way, env)
  }
  const summary = (ms) => {
    const sorted = [...ms].sort((a, b) => a - b)
    const middle = sorted.length >> 1
    return { medianMs: sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2, ms }
  }
  console.log(JSON.stringify({
    command,
    rounds,
    status: expected.status,
    disabled: summary(times.disabled),
    reused: summary(times.reused)
  }))
} finally {
  rmSync(cache, { recursive: true, force: true })
}
