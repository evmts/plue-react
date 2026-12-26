/**
 * The pilot: `bun redacted-replay/run.ts [--set <name>] [--write]`.
 *
 * Runs the fifty private sessions, rebuilds a fixture from each history, scans
 * what crossed the boundary for the 300 canaries, then replays each fixture and
 * compares signatures. Exit 0 is go, 1 is kill, 2 is neither.
 */
import * as Effect from "effect/Effect"
import { readFileSync, writeFileSync } from "node:fs"
import { leaked } from "./canaries.ts"
import { type Fixture, rebuild, signatureOf, Unsupported } from "./fixture.ts"
import { type History, run } from "./loop.ts"
import { sessionOf } from "./replay.ts"
import { sessions } from "./sessions.ts"

const setAt = process.argv.indexOf("--set")
const set = setAt < 0 ? "first" : process.argv[setAt + 1] ?? "first"
const file = new URL("fixtures.json", import.meta.url)
const text = (value: unknown): string => JSON.stringify(value)
const play = (session: Parameters<typeof run>[0]): Promise<History> => Effect.runPromise(run(session))

const fixtures: Record<string, Fixture> = {}
const signatures = new Set<string>()
const missed: Array<{ readonly id: string; readonly why: string }> = []
let planted = 0
let present = 0
let leaks = 0
let failing = 0
let reproduced = 0
let masked = 0

for (const { canaries, id, session } of sessions(set)) {
  const history = await play(session)
  const original = signatureOf(history)
  planted += canaries.length
  // Positive control: a canary the scan cannot find in the private history proves nothing by its absence later.
  present += leaked(text(history), canaries).length
  if (original.ending !== "answered") failing++
  signatures.add(text(original))

  // Baseline: the same session with every private string masked instead of rebuilt.
  const mask = await play({
    ...session,
    session: "masked",
    prompt: "[REDACTED]",
    replies: session.replies.map(() => "[REDACTED]"),
    tools: []
  })
  if (text(signatureOf(mask)) === text(original)) masked++

  let fixture: Fixture
  try {
    fixture = rebuild(history)
  } catch (error) {
    if (!(error instanceof Unsupported)) throw error
    missed.push({ id, why: `no fixture: ${error.message}` })
    leaks += leaked(error.message, canaries).length
    continue
  }
  fixtures[id] = fixture
  const replayed = await play(sessionOf(fixture))
  const observed = signatureOf(replayed)
  leaks += leaked(text(fixture) + text(sessionOf(fixture)) + text(replayed), canaries).length
  if (text(observed) === text(fixture.expected) && text(observed) === text(original)) reproduced++
  else missed.push({ id, why: "different signature" })
  if (process.argv.includes("--explain") && text(observed) !== text(original)) {
    console.error(id, `\n  want ${text(original)}\n  got  ${text(observed)}`)
  }
}

const built = `{\n${Object.entries(fixtures).map(([id, fixture]) => `${text(id)}: ${text(fixture)}`).join(",\n")}\n}\n`
if (process.argv.includes("--write")) writeFileSync(file, built)
// Two sets differ only in their canaries, so equal bytes mean no canary decided any byte.
const sameAsCommitted = built === readFileSync(file, "utf8")

const verdict = leaks > 0 || reproduced < 30
  ? "kill"
  : planted === 300 && present === 300 && failing === 50 && reproduced >= 40 && sameAsCommitted ? "go" : "neither"
console.log(JSON.stringify({
  set, sessions: 50, failing, planted, present, leaks, fixtures: Object.keys(fixtures).length,
  reproduced, distinctSignatures: signatures.size, reproducedByMasking: masked, sameAsCommitted, missed, verdict
}, null, 2))
process.exit(verdict === "go" ? 0 : verdict === "kill" ? 1 : 2)
