/** Summarize one attempt's Smithers --results-file documents without forwarding runner text. */
export interface WorkspaceShard {
  /** Zero-based index assigned by the host from the expected artifact name. */
  readonly index: number
  readonly report: unknown
}

const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
const duration = (x: unknown): x is number => typeof x === "number" && Number.isFinite(x) && x >= 0 && x <= 604_800_000
const reasons = new Map([
  ["it passed, but failed when confined to its declared inputs", "confinement"],
  ["it passed, but failed when confined to its declared inputs, on an earlier run", "prior confinement"],
  ["an installed tree changed after it was planned", "install changed"],
  ["the inputs of a target it waits for changed while that one ran", "dependency changed"],
  ["the target declares cache: false", "cache off"],
  ["the target opens the network, which no key covers", "network"]
])

/**
 * The host binds reports to one repository, revision, run and attempt before calling.
 * Missing shards give partial totals. Reject ambiguous or inconsistent receipts.
 * Times overlap across runners. Report the slowest target and maximum planning
 * time separately and count rows including source groups, never a test pass rate.
 * Failures and confinement retries each include up to four longest examples
 * with host-approved names and zero-based shard indices for evidence links.
 * slowTests ranks the longest reported file per final Vitest attempt, up
 * to four distinct files. Missing or implausible samples give no attribution.
 * testFiles can identify a failure in the final run or a measured discarded attempt.
 * The host supplies a map per package directory at this revision, keyed by
 * SHA-256 of the package-relative test path. Never echo a path from a receipt.
 * For grouped Vitest units, testGroups lists approved parent labels. The
 * suffix names a batch, not its failing file. Rank up to four distinct files
 * by the time spent in their discarded group, separately from direct tests.
 * An optional strict budget counts executions taking at least budgetMs.
 * Successful and failed executions are separate. Queueing is outside this measure.
 * failedShards also keeps counts and four examples per failing shard so that
 * a long failure on one runner cannot hide an entire failing shard.
 */
export function workspaceResults(
  expected: number,
  shards: ReadonlyArray<WorkspaceShard>,
  labels: ReadonlyMap<string, string> = new Map(),
  { budgetMs, testFiles, testGroups }: {
    readonly budgetMs?: number
    readonly testGroups?: ReadonlySet<string>
    readonly testFiles?: ReadonlyMap<string, ReadonlyMap<string, string>>
  } = {}
) {
  if (budgetMs !== undefined && (!Number.isSafeInteger(budgetMs) || budgetMs <= 0)) return undefined
  if (!Number.isInteger(expected) || expected < 1 || expected > 64 || !shards.length || shards.length > expected) {
    return undefined
  }
  const displayName = (label: string) => {
    const name = labels.get(label)
    return name && /^[a-zA-Z0-9 ._-]{1,40}$/.test(name) ? name : "target"
  }
  const executions = new Map<string, { name: string; runs: number; ms: number }>()
  type Sample = { name: string; ms: number; shard: number }
  const overBudget = new Set<number>()
  let slowPassed = 0
  let slowFailed = 0
  const isolation = { timed: 0, prior: 0, untimed: 0 }
  let longestPassing: Sample | undefined
  const confinement: Array<Sample> = []
  const failures: Array<Sample> = []
  const failedShards: Array<{ shard: number; count: number; examples: Array<Sample> }> = []
  const failedAttempts: Array<Sample> = []
  type Retry = Sample & { file: string; matrix?: string }
  const discardedTests: Array<Retry> = []
  let slowRetry: Retry & { targetMs: number } | undefined
  type Group = { file: string; ms: number; shard: number }
  const failedTests: Array<Group> = []
  const slowTests: Array<Group> = []
  const discardedGroups: Array<Group> = []
  const orderGroups = (a: Group, b: Group) =>
    b.ms - a.ms || a.shard - b.shard || (a.file < b.file ? -1 : a.file > b.file ? 1 : 0)
  const rankGroup = (groups: Array<Group>, entry: Group) => {
    const existing = groups.findIndex((sample) => sample.file === entry.file)
    if (existing >= 0) {
      if (orderGroups(entry, groups[existing]!) >= 0) return
      groups.splice(existing, 1)
    }
    groups.push(entry)
    groups.sort(orderGroups)
    if (groups.length > 4) groups.pop()
  }
  // A unit suffix identifies a batch. Only a digest resolved against the
  // recorded package can identify which file actually failed.
  const resolveTest = (label: string, key: unknown) => {
    if (!testFiles || typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) return
    const separator = label.indexOf("#")
    const parent = separator < 0 ? label : label.slice(0, separator)
    if (
      separator >= 0 && (!testGroups?.has(parent) ||
        !/^(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.(?:test|spec)\.(?:[cm]?[jt]sx?|vibe)$/.test(label.slice(separator + 1)))
    ) return
    const pkg = /^\/\/([\w./-]*):[\w.-]+$/.exec(parent)?.[1]
    if (pkg === undefined || pkg.includes("..") || pkg.startsWith("/")) return
    const file = testFiles.get(pkg)?.get(key)
    if (
      !file || file.length > 180 || file.includes("..") ||
      !/^(?:tests?|src)\/[\w./-]+\.(?:test|spec)\.(?:[cm]?[jt]sx?|vibe)$/.test(file)
    ) return
    return pkg ? pkg + "/" + file : file
  }
  const compare = (a: Sample, b: Sample) =>
    b.ms - a.ms || a.shard - b.shard || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  // Bound the examples during ingestion. Totals still include every row.
  const rank = <T extends Sample>(examples: Array<T>, sample: T) => {
    examples.push(sample)
    examples.sort(compare)
    if (examples.length > 4) examples.pop()
  }
  // Durations overlap. Neither the first run of a group nor the successful
  // part of a retry is avoidable time. Never present these shares as savings.
  let executedMs = 0
  let retryMs = 0
  let failedMs = 0
  let measured = 0
  let confined = 0
  let retriesComplete = true
  let keysComplete = true
  const seen = new Set<number>()
  const totals = { hit: 0, ran: 0, failed: 0, skipped: 0 }
  const unstored = new Map<string, number>()
  let slowest: { shard: number; ms: number; name: string } | undefined
  let planMs = 0
  let planned = 0
  let started = 0
  let longestSetup: { shard: number; startMs: number; planMs: number; totalMs: number } | undefined
  for (const { index, report } of shards) {
    if (
      !Number.isInteger(index) || index < 0 || index >= expected || seen.has(index) ||
      !object(report) || report.version !== 1 || typeof report.ok !== "boolean" || !object(report.shard) ||
      report.shard.index !== index || report.shard.count !== expected || !object(report.counts) ||
      !Array.isArray(report.results) || !report.results.length || report.results.length > 50_000
    ) return undefined
    seen.add(index)
    const counts = { hit: 0, ran: 0, failed: 0, skipped: 0 }
    const examples: Array<Sample> = []
    const local = new Set<string>()
    let retries = 0
    let priorFailures = 0
    for (const row of report.results) {
      if (!object(row) || typeof row.label !== "string" || !row.label || row.label.length > 1024) return undefined
      if (local.has(row.label)) return undefined
      local.add(row.label)
      const status = row.status
      if (status !== "ran" && status !== "hit" && status !== "failed" && status !== "skipped") return undefined
      const reason = typeof row.notStored === "string" ? reasons.get(row.notStored) : undefined
      const timing = object(row.parts) && object(row.parts.ms) ? row.parts.ms.failedConfinement : undefined
      if (timing !== undefined && (status !== "ran" || reason !== "confinement")) return undefined
      counts[status]++
      totals[status]++
      if (status !== "ran" && status !== "failed") continue
      if (!duration(row.durationMs)) return undefined
      if (status === "ran" && reason === "prior confinement") priorFailures++
      // Compare the original milliseconds. A run just below the limit
      // can round to the same display time as one that missed it.
      if (budgetMs !== undefined && row.durationMs >= budgetMs) {
        overBudget.add(index)
        if (status === "failed") slowFailed++
        else {
          slowPassed++
          // Only per-row evidence links a storage refusal to a slow pass.
          // Older receipts can use the same reason for a remembered failure.
          if (reason === "prior confinement") isolation.prior++
          if (reason === "confinement") {
            if (timing === undefined) isolation.untimed++
            else isolation.timed++
          }
          const sample = { name: displayName(row.label), ms: row.durationMs, shard: index }
          if (!longestPassing || compare(sample, longestPassing) < 0) longestPassing = sample
        }
      }
      // File times are rounded to milliseconds. A discarded attempt cannot
      // contribute time to a file measured during the final attempt.
      const sample = row.slowestTest
      if (
        object(sample) && duration(sample.ms) && Number.isInteger(sample.ms) && sample.ms >= 1000 &&
        sample.ms <= row.durationMs - (duration(timing) ? timing : 0) + 1
      ) {
        const file = resolveTest(row.label, sample.key)
        if (file) rankGroup(slowTests, { file, shard: index, ms: sample.ms })
      }
      executedMs += row.durationMs
      if (!slowest || row.durationMs > slowest.ms || (row.durationMs === slowest.ms && index < slowest.shard)) {
        slowest = { shard: index, ms: row.durationMs, name: displayName(row.label) }
      }
      if (status === "failed") {
        const failure = { name: displayName(row.label), ms: row.durationMs, shard: index }
        rank(failures, failure)
        rank(examples, failure)
        const file = resolveTest(row.label, row.failedTestKey)
        if (file) rankGroup(failedTests, { file, shard: index, ms: row.durationMs })
      }
      // Aggregate policy counts cannot identify which targets actually retried.
      if (status === "ran" && reason === "confinement") {
        // Older runners recorded a whole target even for remembered failures.
        // Only a separate timer proves that this run discarded an attempt.
        if (timing !== undefined) {
          // The parts ledger rounds to tenths of a millisecond.
          if (!duration(timing) || timing > row.durationMs + 0.05) return undefined
          const ms = Math.min(timing, row.durationMs)
          measured++
          failedMs += ms
          const sample = { name: displayName(row.label), ms, shard: index }
          rank(failedAttempts, sample)
          const file = resolveTest(row.label, row.discardedTestKey)
          if (file) {
            if (row.label.includes("#")) rankGroup(discardedGroups, { file, shard: index, ms })
            else {
              const retry: Retry = { ...sample, file }
              const item = row.discardedCase
              if (
                object(item) && (item.backend === "sqlite" || item.backend === "postgres") &&
                typeof item.index === "number" && Number.isInteger(item.index) && item.index > 0 &&
                typeof item.total === "number" && Number.isInteger(item.total) &&
                item.index <= item.total && item.total <= 999999
              ) {
                retry.matrix = item.backend + " case " + item.index + " of " + item.total
                if (item.reason === "assertion" || item.reason === "timeout" || item.reason === "failure") {
                  // A rounded case timer can differ by half a millisecond from the outer timer.
                  const timed = typeof item.ms === "number" && Number.isInteger(item.ms) &&
                    item.ms >= 0 && item.ms < 86_400_000 && item.ms <= Math.round(ms)
                  retry.matrix += " (" + item.reason + (timed ? ", " + item.ms + "ms" : "") + ")"
                }
              }
              rank(discardedTests, retry)
              // A short discarded attempt can prevent reuse of a long passing
              // target. Rank by total time separately from the discarded time.
              if (
                budgetMs !== undefined && row.durationMs >= budgetMs &&
                (!slowRetry || row.durationMs > slowRetry.targetMs ||
                  (row.durationMs === slowRetry.targetMs && compare(retry, slowRetry) < 0))
              ) slowRetry = { ...retry, targetMs: row.durationMs }
            }
          }
        }
        confined++
        retries++
        retryMs += row.durationMs
        rank(confinement, { name: displayName(row.label), ms: row.durationMs, shard: index })
      }
      if (status === "ran" && shards.length > 1 && keysComplete) {
        // Older receipts can lack keys. Keep their other evidence, but never
        // infer identical inputs from a label alone. The prefix is fixed width.
        if (typeof row.key !== "string" || !/^[a-f0-9]{64}$/.test(row.key)) {
          keysComplete = false
          executions.clear()
          continue
        }
        const id = row.key + row.label
        const group = executions.get(id)
        if (group) {
          group.runs++
          group.ms += row.durationMs
        } else executions.set(id, { name: displayName(row.label), runs: 1, ms: row.durationMs })
      }
    }
    for (const [kind, count] of Object.entries(counts)) if (report.counts[kind] !== count) return undefined
    if (counts.failed) failedShards.push({ shard: index, count: counts.failed, examples })
    if (report.ok && counts.failed > 0) return undefined
    if (!report.ok && counts.failed === 0 && counts.skipped === 0) return undefined
    if (report.parts !== undefined) {
      if (!object(report.parts) || !object(report.parts.ms) || !duration(report.parts.ms.plan)) return undefined
      planned++
      planMs = Math.max(planMs, report.parts.ms.plan)
      // Parts.beforeRun records successive phases. Independent maxima can
      // describe a delay that no single runner experienced.
      const { start, plan } = report.parts.ms
      if (start !== undefined) {
        if (!duration(start)) return undefined
        started++
        const totalMs = start + plan
        if (
          !longestSetup || totalMs > longestSetup.totalMs ||
          (totalMs === longestSetup.totalMs && index < longestSetup.shard)
        ) {
          longestSetup = { shard: index, startMs: start, planMs: plan, totalMs }
        }
      }
    }
    // Some policies are recorded only in the aggregate, not in individual rows.
    if (report.notStored !== undefined) {
      if (!Array.isArray(report.notStored) || report.notStored.length > 256) return undefined
      let total = 0
      let reportedRetries = 0
      let reportedPrior = 0
      const distinct = new Set<string>()
      for (const item of report.notStored) {
        if (
          !object(item) || typeof item.reason !== "string" || !item.reason || item.reason.length > 1024 ||
          distinct.has(item.reason) || typeof item.count !== "number" || !Number.isSafeInteger(item.count) ||
          item.count < 1 || item.count > counts.ran - total
        ) return undefined
        total += item.count
        distinct.add(item.reason)
        const reason = reasons.get(item.reason) ?? "other"
        if (reason === "confinement") reportedRetries = item.count
        if (reason === "prior confinement") reportedPrior = item.count
        unstored.set(reason, (unstored.get(reason) ?? 0) + item.count)
      }
      if (retries > reportedRetries || priorFailures > reportedPrior) return undefined
      if (retries < reportedRetries) retriesComplete = false
    }
  }
  let groups = 0
  let extraRuns = 0
  let totalMs = 0
  let largest: { name: string; runs: number; ms: number } | undefined
  for (const group of executions.values()) {
    if (group.runs < 2) continue
    groups++
    extraRuns += group.runs - 1
    totalMs += group.ms
    if (
      !largest || group.ms > largest.ms ||
      (group.ms === largest.ms &&
        (group.runs > largest.runs || (group.runs === largest.runs && group.name < largest.name)))
    ) largest = group
  }
  const repeated = keysComplete && seen.size > 1 ? { groups, extraRuns, totalMs, largest } : undefined
  const rows = totals.hit + totals.ran + totals.failed + totals.skipped
  const causes = [...unstored].sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  const elapsed = (ms: number) => {
    if (ms > 0 && ms < 1000) return "<1s"
    const seconds = Math.round(ms / 1000)
    return seconds < 60 ? seconds + "s" : Math.floor(seconds / 60) + "m " + seconds % 60 + "s"
  }
  const detail = [
    (seen.size < expected ? "Partial " : "") + seen.size + "/" + expected + " shards",
    "Cache hits " + totals.hit + " of " + rows + " rows including source groups",
    totals.ran + " ran, " + totals.failed + " failed, " + totals.skipped + " skipped",
    ...(causes.length ? ["Unstored rows · " + causes.map(([name, count]) => count + " " + name).join(", ")] : []),
    ...(slowest ? ["Longest " + slowest.name + " " + elapsed(slowest.ms) + " (shard " + slowest.shard + ")"] : []),
    ...(planned === seen.size ? ["Max planning " + elapsed(planMs)] : []),
    ...(largest ?
      [
        "Same label and key · " + extraRuns + (extraRuns === 1 ? " extra run" : " extra runs"),
        "Largest group · " + largest.name + " · " + largest.runs + " runs · " + elapsed(largest.ms) + " combined"
      ] :
      [])
  ].join(" · ")
  // A group includes its first execution. A retried target may also be
  // repeated on another shard, so the two shares need not add up to 100%.
  const share = (ms: number) => {
    const percent = ms / executedMs * 100
    return percent > 0 && percent < 0.1 ? "<0.1%" : percent.toFixed(1) + "%"
  }
  const shares = executedMs > 0 ?
    [
      ...(repeated?.groups ? ["repeated groups " + share(repeated.totalMs)] : []),
      ...(retriesComplete && confined ? ["confinement rows " + share(retryMs)] : []),
      ...(retriesComplete && measured > 0 && measured === confined ?
        ["discarded attempts " + share(failedMs) + " (" + elapsed(failedMs) + ")"] :
        [])
    ] :
    []
  const seconds = (ms: number) => ms === 0 ? "0s" : ms < 100 ? "<0.1s" : (ms / 1000).toFixed(1) + "s"
  const preparation = started === seen.size && longestSetup ?
    {
      ...longestSetup,
      detail: "Longest startup and planning · shard " + longestSetup.shard + " · " +
        seconds(longestSetup.totalMs) + " total · " + seconds(longestSetup.startMs) + " startup · " +
        seconds(longestSetup.planMs) + " planning"
    } :
    undefined
  const timeDetail = shares.length ? "Summed target time · " + shares.join(", ") : undefined
  return {
    ...totals,
    rows,
    detail,
    timeDetail,
    ...(budgetMs === undefined ? {} : {
      budget: { budgetMs, shards: overBudget.size, ran: slowPassed, failed: slowFailed, isolation, longestPassing }
    }),
    preparation,
    complete: seen.size === expected,
    slowest,
    causes,
    repeated,
    confinement,
    failedAttempts,
    failedTests,
    slowTests,
    discardedTests,
    ...(slowRetry ? { slowRetry } : {}),
    discardedGroups,
    failedShards: failedShards.sort((a, b) => a.shard - b.shard),
    failures
  }
}

/**
 * Compare observed result rows to one complete earlier attempt. A label can
 * run on multiple shards with different keys. Match any prior key for that
 * label, independent of placement. Matching says nothing about storage or
 * eligibility. Only the receipt's hit count proves reuse.
 */
export function compareWorkspaceKeys(
  expected: number,
  current: ReadonlyArray<WorkspaceShard>,
  baseline: ReadonlyArray<WorkspaceShard>
) {
  const sample = workspaceResults(expected, current)
  if (!sample || !workspaceResults(expected, baseline)?.complete) return undefined
  const earlier = new Map<string, Set<string>>()
  let matched = 0
  let changed = 0
  let added = 0
  for (const prior of [true, false]) {
    const shards = prior ? baseline : current
    for (const { report } of shards) {
      if (!object(report) || !Array.isArray(report.results)) return undefined
      for (const row of report.results) {
        if (
          !object(row) || typeof row.label !== "string" || typeof row.key !== "string" ||
          !/^[a-f0-9]{64}$/.test(row.key)
        ) {
          return undefined
        }
        const keys = earlier.get(row.label)
        if (prior) {
          if (keys) keys.add(row.key)
          else earlier.set(row.label, new Set([row.key]))
        } else if (!keys) added++
        else if (keys.has(row.key)) matched++
        else changed++
      }
    }
  }
  return { rows: sample.rows, complete: sample.complete, matched, changed, added }
}

const oneJob = (v: unknown) => object(v) && v.total === 1 && v.replayed === 1
const count = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= 1_000_000
const omitted = (v: Record<string, unknown>) => {
  let found = false
  for (
    const field of [
      "notRead",
      "notReplayed",
      "notReplayedCommits",
      "runnerSteps",
      "stepsLeftOut",
      "toolVersions",
      "withheld"
    ]
  ) {
    const values = v[field]
    if (values === undefined) continue
    if (!Array.isArray(values)) return
    if (values.length) found = true
  }
  return found
}

function replayRun(value: unknown) {
  if (!object(value) || !object(value.counts) || !duration(value.wallMs)) return
  const { hit, ran, failed, skipped } = value.counts
  if (!count(hit) || !count(ran) || !count(failed) || !count(skipped)) return
  const total = hit + ran + failed + skipped
  if (value.ok !== (failed === 0) || total === skipped) return
  return { ok: value.ok, hit, ran, skipped, total }
}

/**
 * Read a single explicitly selected job from a Smithers CI v1 JSON replay.
 * The host supplies the trusted first-parent history, oldest first including
 * the warmup. Accept only a prefix, so a disk stop cannot prove the head.
 * Counts describe normal-mode steps and observed outcomes. No speedup,
 * whole-workflow verdict, machine identity or package version is inferred.
 */
export function replayResults(
  scope: { readonly repository: string; readonly job: string; readonly history: ReadonlyArray<string> },
  report: unknown
) {
  const { repository, job, history } = scope
  if (
    !repository || !job || history.length < 2 || history.length > 1001 ||
    new Set(history).size !== history.length ||
    !history.every((sha) =>
      typeof sha === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha) && sha.length === history[0]!.length
    ) ||
    !object(report) || report.version !== 1 || report.repository !== repository || !oneJob(report.jobs) ||
    !object(report.firstRun) || report.firstRun.commit !== history[0] ||
    !duration(report.firstRun.baselineMs) || !duration(report.firstRun.normalMs) || report.cold !== undefined ||
    !object(report.asked) || !Array.isArray(report.asked.jobs) || report.asked.jobs.length !== 1 ||
    report.asked.jobs[0] !== job || !Array.isArray(report.asked.needed) || report.asked.needed.length !== 0 ||
    !count(report.asked.notAsked) || !count(report.flaky) || !count(report.mismatches) ||
    !Array.isArray(report.commits) || !report.commits.length || report.commits.length >= history.length ||
    (report.stopped !== undefined && typeof report.stopped !== "string")
  ) return
  const expected = history.length - 1
  const pairs = report.commits.length
  const stopped = report.stopped !== undefined
  const omissions = omitted(report)
  if (omissions === undefined) return
  let incomplete = omissions || stopped || pairs < expected
  let passed = 0, bothFailed = 0, disputed = 0, hits = 0, ran = 0, skipped = 0, mismatches = 0
  let headPassed = false
  for (const [index, row] of report.commits.entries()) {
    if (!object(row) || row.commit !== history[index + 1] || !oneJob(row.jobs) || !Array.isArray(row.mismatches)) return
    const baseline = replayRun(row.baseline)
    const normal = replayRun(row.normal)
    const missing = omitted(row)
    if (!baseline || !normal || baseline.hit || normal.total !== baseline.total || missing === undefined) return
    mismatches += row.mismatches.length
    hits += normal.hit
    ran += normal.ran
    skipped += normal.skipped
    const partial = missing || baseline.skipped > 0 || normal.skipped > 0
    if (partial) incomplete = true
    if (row.mismatches.length || baseline.ok !== normal.ok) disputed++
    else if (!baseline.ok) bothFailed++
    else if (!partial) {
      passed++
      if (index === expected - 1) headPassed = true
    }
  }
  if (mismatches !== report.mismatches) return
  return {
    expected,
    pairs,
    passed,
    bothFailed,
    disputed,
    hits,
    ran,
    skipped,
    stopped,
    flaky: report.flaky,
    otherJobs: report.asked.notAsked,
    incomplete,
    headPassed
  }
}
