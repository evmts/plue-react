/**
 * node run.ts                  288 scripted replays, the sweep, and results/
 * node run.ts --score F.jsonl  score 288 recorded live runs instead
 */
import * as fs from "node:fs"
import * as path from "node:path"
import { type Arm, arms, clarify, preflight } from "./arms.ts"
import { cases, controls, failures } from "./cases.ts"
import { type Behavior, episode, midpoint, scripted } from "./replay.ts"
import { repeats, type Run, score } from "./score.ts"
import { apply } from "./tool.ts"

export const grid = async (behavior: Behavior, seed: number) => {
  const runs: Array<Run & { readonly calls: number }> = []
  for (const item of cases) {
    for (const arm of arms) {
      for (let repeat = 0; repeat < repeats; repeat++) {
        const { calls, pass } = await episode(item, arm, scripted(item, repeat, seed, behavior))
        runs.push({ case: item.id, arm, repeat, pass, model: "scripted", calls })
      }
    }
  }
  return runs
}

/** What the real tool and the interventions do. No assumption about an agent enters here. */
export const facts = async () => {
  const rows = []
  for (const item of failures) {
    const real = await apply(item.files, item.draft)
    const has = (message: string | undefined) => message !== undefined && item.needs!.every((f) => message.includes(f))
    rows.push({
      case: item.id,
      group: item.group,
      tool: real.ok ? "accepted, wrong result" : `refused: ${real.code}`,
      enoughNow: !real.ok && has(real.message),
      enoughWithClearerError: !real.ok && has(clarify(item.files, item.draft, real.message)),
      enoughWithPreflight: has(await preflight(item.files, item.draft))
    })
  }
  const stopped = []
  for (const item of controls) if (await preflight(item.files, item.draft)) stopped.push(item.id)
  return { rows, controlsStoppedByPreflight: stopped }
}

const levels = [0, 0.25, 0.5, 0.75, 1]
/** Every mix of the four assumed chances, to show how much of the verdict they decide. */
export const sweep = async (seeds: number) => {
  const verdicts: Record<string, number> = { GO: 0, KILL: 0, NEITHER: 0 }
  const best = Object.fromEntries(arms.map((arm) => [arm, 0])) as Record<Arm, number>
  const share: Record<string, Array<number>> = { heed: [], act: [], reread: [], verify: [] }
  for (const key in share) share[key] = levels.map(() => 0)
  let total = 0
  for (const heed of levels) for (const act of levels) for (const reread of levels) for (const verify of levels) {
    for (let seed = 0; seed < seeds; seed++) {
      const { byArm, verdict } = score(await grid({ heed, act, reread, verify }, seed))
      total++
      verdicts[verdict]!++
      if (verdict === "GO") {
        for (const [key, level] of Object.entries({ heed, act, reread, verify })) share[key]![levels.indexOf(level)]!++
      }
      for (const arm of arms) if (byArm[arm].gain >= 5 && byArm[arm].controlsLost <= 1) best[arm]++
    }
  }
  return { settings: levels.length ** 4, seeds, total, verdicts, armMeetsGo: best, levels, goCountByLevel: share }
}

const reseed = async (behavior: Behavior, seeds: number) => {
  const verdicts: Record<string, number> = { GO: 0, KILL: 0, NEITHER: 0 }
  for (let seed = 0; seed < seeds; seed++) verdicts[score(await grid(behavior, seed)).verdict]!++
  return { behavior, seeds, verdicts }
}

if (process.argv[1] === import.meta.filename) {
  const at = process.argv.indexOf("--score")
  if (at > 0) {
    const file = process.argv[at + 1]
    if (!file) throw new Error("--score needs a file")
    const lines = fs.readFileSync(file, "utf8").split("\n").filter((line) => line !== "")
    console.log(JSON.stringify(score(lines.map((line) => JSON.parse(line))), null, 2))
  } else {
    const runs = await grid(midpoint, 0)
    const summary = {
      warning: "Scripted agent, no model calls. The verdict is not evidence about any model.",
      runs: runs.length,
      toolFacts: await facts(),
      midpoint: { behavior: midpoint, seed: 0, ...score(runs) },
      // Reads every sufficient message rightly, always heeds, never recovers unaided: the most each arm can add.
      ceiling: score(await grid({ heed: 1, act: 1, reread: 0, verify: 0 }, 0)),
      // The same agent, but it always looks again unaided.
      selfRecovering: score(await grid({ heed: 1, act: 1, reread: 1, verify: 1 }, 0)),
      sameSettingsOtherSeeds: await reseed(midpoint, 200),
      sweep: await sweep(3)
    }
    const out = path.join(import.meta.dirname, "results")
    fs.mkdirSync(out, { recursive: true })
    fs.writeFileSync(path.join(out, "runs.jsonl"), runs.map((run) => JSON.stringify(run)).join("\n") + "\n")
    fs.writeFileSync(path.join(out, "summary.json"), JSON.stringify(summary, null, 2) + "\n")
    console.log(JSON.stringify(summary, null, 2))
  }
}
