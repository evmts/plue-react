import * as Schema from "effect/Schema"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { gunzipSync } from "node:zlib"
import { expect, it } from "vitest"
import { readPinnedRuns } from "../../src/predictive/BenchmarkCli.ts"
import { selectCorpusSubset } from "../../src/predictive/BenchmarkNormalize.ts"
import { normalizeArchivedGhRuns } from "../../src/predictive/BenchmarkNormalize.ts"
import { ArchivedGhRun, parsePinnedCorpus } from "../../src/predictive/BenchmarkSchema.ts"

const directory = new URL("../../benchmarks/", import.meta.url)
const manifest = JSON.parse(readFileSync(new URL("predictive-repos.json", directory), "utf8"))
const pins = parsePinnedCorpus(manifest)
const decodeRun = Schema.decodeUnknownSync(ArchivedGhRun)

it("retains a smaller development set and independent repositories for the full run", () => {
  const fast = pins.filter((pin) => pin.fastSubset)
  expect(fast.length).toBeGreaterThanOrEqual(3)
  expect(fast.length).toBeLessThan(pins.length)
  expect(new Set(pins.map((pin) => pin.repo.split("/")[0])).size).toBeGreaterThanOrEqual(8)
})

for (const [index, pin] of pins.entries()) {
  it(`matches the pinned GitHub records for ${pin.repo}`, () => {
    const path = `gh-runs/${pin.repo.replace("/", "__")}.jsonl.gz`
    expect(pin.archivedRunsFile).toBe(path)
    const bytes = gunzipSync(readFileSync(new URL(path, directory)), { maxOutputLength: 32 * 1024 * 1024 })
    expect(createHash("sha256").update(bytes).digest("hex")).toBe(manifest[index].archiveSha256)
    const runs = bytes.toString("utf8").trimEnd().split("\n").map((line) => decodeRun(JSON.parse(line)))
    expect(runs.map((run) => run.runId)).toEqual(pin.runIds)
    expect(runs.every((run) => run.repo === pin.repo && run.workflowId === pin.workflowId)).toBe(true)
    expect(new Set(runs.map((run) => run.commit)).size).toBe(runs.length)
    const times = runs.map((run) => new Date(run.createdAt).getTime())
    expect(times.every((time, i) => Number.isFinite(time) && (i === 0 || time >= times[i - 1]!))).toBe(true)
    const { accounting, missingPinnedRunIds, observations } = normalizeArchivedGhRuns(runs, {
      requireCompleteRoster: true,
      ciJobs: pin.ciJobs,
      pinnedRunIds: pin.runIds
    })
    expect(missingPinnedRunIds).toEqual([])
    expect(accounting.accountingValid).toBe(true)
    expect(accounting.includedRuns + accounting.excludedRuns.length).toBe(pin.runIds.length)
    const eligible = [...new Set(observations.map((item) => Number(item.runId)))]
    const firstHoldout = eligible[Math.floor(eligible.length * 0.7)]!
    expect(pin.developmentRunCount).toBe(pin.runIds.indexOf(firstHoldout))
    const wide = selectCorpusSubset(pins, { scope: "fast", onlyRepos: [pin.repo], maxFastRunsPerRepo: 10000 })
    expect(wide.entries[0]!.runIds.every((id) => id < firstHoldout)).toBe(true)
    const jobCount = runs.reduce((count, run) => count + run.jobs.length, 0)
    const excluded = Object.values(accounting.excludedJobsByReason).reduce((sum, n) => sum + n, 0)
    // The pinned cohort has one attempt per run. Two matrix jobs must never
    // be combined into an apparent retry by lossy job label normalization.
    expect(observations.length + excluded).toBe(jobCount)
    expect(observations.every((item) => item.attempts.length === 1)).toBe(true)
  })
}

it("fails closed on modified bytes and cross-project inputs, with no overlap between fast runs and full holdout", () => {
  const sample = pins[0]!
  const file = fileURLToPath(new URL(sample.archivedRunsFile!, directory))
  expect(() => readPinnedRuns(file, { ...sample, archiveSha256: "0".repeat(64) })).toThrow(/checksum/)
  expect(() => readPinnedRuns(file, { ...sample, workflowId: sample.workflowId + 1 })).toThrow(/workflow/)
  const fast = selectCorpusSubset(pins, { scope: "fast" })
  expect(fast.entries).toHaveLength(6)
  for (const subset of fast.entries) {
    const entry = pins.find((pin) => pin.repo === subset.repo)!
    expect(subset.runIds).toEqual(entry.runIds.slice(0, 48))
    const runs = readPinnedRuns(fileURLToPath(new URL(entry.archivedRunsFile!, directory)), entry)
    const ids = [
      ...new Set(
        normalizeArchivedGhRuns(runs, { requireCompleteRoster: true, ciJobs: entry.ciJobs }).observations.map((item) =>
          item.runId
        )
      )
    ]
    const holdout = new Set(ids.slice(Math.floor(ids.length * 0.7)))
    expect(subset.runIds.some((id) => holdout.has(String(id)))).toBe(false)
  }
})

it("rejects incomplete job matrices before replay, including the fixed non-matrix roster", () => {
  const pin = pins[0]!
  const runs = readPinnedRuns(fileURLToPath(new URL(pin.archivedRunsFile!, directory)), pin)
  for (const conclusion of ["skipped", "neutral", "cancelled"]) {
    const job = runs[0]!.jobs[0]!
    const roster = normalizeArchivedGhRuns([{ ...runs[0]!, jobs: [{ ...job, conclusion }, runs[0]!.jobs[1]!] }], {
      requireCompleteRoster: true,
      ciJobs: [job.name, runs[0]!.jobs[1]!.name]
    })
    expect(roster.observations).toHaveLength(0)
    expect(roster.accounting.excludedRuns).toHaveLength(1)
  }
  const missing = normalizeArchivedGhRuns(runs.slice(0, 1), { requireCompleteRoster: true, ciJobs: ["not present"] })
  expect(missing.accounting.excludedByReason.missing_jobs).toBe(1)
  expect(missing.observations).toHaveLength(0)
  const base = { ...runs[0]!, status: "completed", conclusion: "success" }
  const { startedAt: _start, ...withoutStart } = { ...base.jobs[0]!, status: "completed", conclusion: "success" }
  const noClock = normalizeArchivedGhRuns([{ ...base, jobs: [withoutStart] }])
  expect(noClock.observations).toHaveLength(1)
  expect(noClock.observations[0]).not.toHaveProperty("jobStartedAt")
  const retry = normalizeArchivedGhRuns([
    { ...base, runAttempt: 1, jobs: [withoutStart] },
    { ...base, runAttempt: 2, conclusion: "cancelled", jobs: [{ ...withoutStart, name: "other" }] }
  ], { requireCompleteRoster: true, ciJobs: [withoutStart.name, "other"] })
  expect(retry.observations).toHaveLength(0)
  expect(retry.accounting.excludedByReason.missing_jobs).toBe(1)
  expect(retry.accounting.excludedJobsByReason.incomplete).toBe(1)
  const attempts = normalizeArchivedGhRuns(
    [runs[0]!, { ...runs[0]!, runAttempt: 2 }].reverse().map(({ runAttempt, ...r }) =>
      runAttempt === 1 ? r : { ...r, runAttempt: 2 }
    )
  )
  expect(attempts.accounting.includedRuns).toBe(1)
})
