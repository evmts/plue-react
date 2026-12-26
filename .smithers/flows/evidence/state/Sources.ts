import type { Receipt, Source } from "./State.ts"

/** An injected, host-owned GET. Give each adapter only the access it needs. */
export type Get = (url: string, signal: AbortSignal) => Promise<Response>
type About = Omit<Source, "read">
const object = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x)
function version(value: string) {
  if (value.length > 160) return false
  const match =
    /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
      .exec(value)
  return !!match && !match[4]?.split(".").some((part) => /^0[0-9]+$/.test(part))
}

/** Don't expose URLs, response bodies or exception messages in diagnostics. */
export async function documentJson(response: Response, expectedStatus?: number): Promise<unknown> {
  if ((expectedStatus === undefined ? !response.ok : response.status !== expectedStatus) || !response.body) {
    await response.body?.cancel()
    throw new Error("Missing evidence")
  }
  const data = await documentText(response)
  try {
    return JSON.parse(data) as unknown
  } catch {
    throw new TypeError("Invalid evidence document")
  }
}

/** Read at most 512 KiB of strict UTF-8. The caller must check status and type first. */
export async function documentText(response: Response): Promise<string> {
  if (!response.body) throw new Error("Missing evidence")
  const stream = response.body.getReader()
  const decoder = new TextDecoder("utf-8", { fatal: true })
  let size = 0
  let data = ""
  try {
    for (;;) {
      const chunk = await stream.read()
      if (chunk.done) return data + decoder.decode()
      size += chunk.value.byteLength
      if (size > 512 * 1024) throw new RangeError("Evidence exceeds size limit")
      data += decoder.decode(chunk.value, { stream: true })
    }
  } finally {
    await stream.cancel()
  }
}

/** Return the verified peer's expiry (Unix ms), or undefined for an untrusted or missing peer. */
export type PeerExpiry = (host: string, signal: AbortSignal) => Promise<number | undefined>

/** A valid certificate is separate evidence from the service behind it. */
export function tlsExpiry(info: About, peer: PeerExpiry, minimumDays = 14, now = Date.now): Source {
  const url = new URL(info.url)
  if (
    url.protocol !== "https:" || url.port || url.username || url.password || url.search || url.hash ||
    !Number.isSafeInteger(minimumDays) || minimumDays < 1 || minimumDays > 3650
  ) throw new TypeError("Invalid certificate configuration")
  const minimum = minimumDays * 86_400_000
  const { hostname } = url
  const { ttlMs } = info
  return recorded(info, async (signal) => {
    const expiry = await peer(hostname, signal)
    if (expiry === undefined || !Number.isSafeInteger(expiry) || expiry <= 0 || expiry > 8_640_000_000_000_000) {
      return undefined
    }
    const at = now()
    const margin = expiry - at - minimum
    // A cached pass must remain true through the full freshness interval.
    return {
      at,
      status: margin < 0 ? "fail" : margin < ttlMs ? "partial" : "pass",
      detail: "TLS expiry " + new Date(expiry).toISOString() + " · minimum " + minimumDays + "d"
    }
  })
}

/** Check one fixed HTML page. Only host labels and outcomes enter the receipt. */
export function htmlPage(
  info: About,
  get: Get,
  checks: Readonly<Record<string, (html: string) => boolean | Promise<boolean>>>,
  now = Date.now
): Source {
  const rules = Object.entries(checks)
  if (
    !rules.length || rules.length > 8 ||
    rules.some(([label, check]) =>
      !label.trim() || label.length > 56 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp},·]/u.test(label) || typeof check !== "function"
    )
  ) throw new TypeError("Invalid HTML checks")
  const { url } = info
  return {
    ...info,
    url,
    async read(signal) {
      const response = await get(url, signal)
      const { status, headers, redirected } = response
      if ([401, 403, 408, 429].includes(status) || status >= 500 || !status) {
        await response.body?.cancel()
        throw new Error("Page observation unavailable")
      }
      const type = headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
      if (status !== 200 || redirected || type !== "text/html" || headers.has("content-range")) {
        await response.body?.cancel()
        const detail = redirected
          ? "Page redirected"
          : status !== 200
          ? "Unexpected HTTP " + status
          : "Expected complete HTML"
        return { at: now(), status: "fail", detail }
      }
      const html = await documentText(response)
      if (!html.trim()) return { at: now(), status: "fail", detail: "Empty HTML" }
      const failed: Array<string> = []
      for (const [label, check] of rules) {
        const result = await check(html)
        if (typeof result !== "boolean") throw new TypeError("Invalid HTML check result")
        if (!result) failed.push(label)
      }
      return {
        at: now(),
        status: failed.length ? "fail" : "pass",
        detail: failed.length ?
          "HTML differs · " + failed.join(", ") :
          "HTML matches · " + rules.map(([label]) => label).join(", ")
      }
    }
  }
}

function registryTarget(name: string, tag: string) {
  return /^(@[a-z0-9][a-z0-9_.-]*\/)?[a-z0-9][a-z0-9_.-]*$/.test(name) &&
    (version(tag) || /^[a-z][a-z0-9-]*$/.test(tag))
}

/** Validate the registry response before using any of its command or dependency declarations. */
export async function npmManifest(response: Response, name: string, tag: string) {
  if (response.redirected || response.headers.has("content-range")) {
    await response.body?.cancel()
    throw new Error("Incomplete registry response")
  }
  const pkg = await documentJson(response, 200)
  if (
    !registryTarget(name, tag) || !object(pkg) || pkg.name !== name ||
    typeof pkg.version !== "string" || !version(pkg.version) || (version(tag) && pkg.version !== tag)
  ) throw new TypeError("Unexpected package")
  const { bin, dependencies, dist } = pkg
  const integrity = object(dist) ? dist.integrity : undefined
  return {
    version: pkg.version,
    integrity: typeof integrity === "string" && integrity.trim() ? integrity : undefined,
    declares(command: string) {
      const entry = object(bin) && Object.hasOwn(bin, command) ?
        bin[command]
        : name.split("/").at(-1) === command && typeof bin === "string"
        ? bin
        : undefined
      return typeof entry === "string" && entry.trim().length > 0
    },
    pins(dependency: string, expected: string) {
      return version(expected) && object(dependencies) && Object.hasOwn(dependencies, dependency) &&
        dependencies[dependency] === expected
    }
  }
}

/** Read an exact registry version or a tag. A manifest never proves a working install. */
export function npmCommand(
  info: Omit<About, "url">,
  get: Get,
  name: string,
  command: string | ReadonlyArray<string>,
  tag = "latest",
  now = Date.now
): Source {
  const part = /^[a-z0-9][a-z0-9_.-]*$/
  const commands = typeof command === "string" ? [command] : Array.isArray(command) ? [...command] : []
  if (
    !registryTarget(name, tag) || commands.length === 0 ||
    commands.some((item) => typeof item !== "string" || !part.test(item)) ||
    new Set(commands).size !== commands.length
  ) throw new TypeError("Invalid package or command")
  const url = "https://registry.npmjs.org/" + name.replace("/", "%2f") + "/" + tag
  return {
    ...info,
    url,
    async read(signal) {
      const response = await get(url, signal)
      if (response.status === 404) {
        await response.body?.cancel()
        return { at: now(), status: "fail", detail: name + "@" + tag + " was not found" }
      }
      const pkg = await npmManifest(response, name, tag)
      const declared: Array<string> = []
      const missing: Array<string> = []
      for (const item of commands) {
        if (pkg.declares(item)) declared.push(item)
        else missing.push(item)
      }
      const summary: Array<string> = []
      if (declared.length) summary.push("declares " + declared.join(", "))
      if (missing.length) summary.push("lacks " + missing.join(", "))
      const detail = name + "@" + pkg.version + " " + summary.join(" · ")
      return {
        at: now(),
        status: missing.length ? "fail" : "pass",
        subject: pkg.version,
        // Keep the receipt usable even when a manifest has many aliases.
        detail: detail.length <= 512 ? detail : declared.length + "/" + commands.length + " required commands declared"
      }
    }
  }
}

/** Confirm an HTTP contract, including expected signed-out refusals. */
export function endpoint(
  info: About,
  get: Get,
  expected: number,
  accept?: (body: unknown, headers: Headers) => boolean,
  now = Date.now
): Source {
  const { url } = info
  return {
    ...info,
    url,
    async read(signal) {
      const response = await get(url, signal)
      const at = now()
      const actual = response.status
      if (actual !== expected || !accept) {
        await response.body?.cancel()
        return {
          at,
          status: actual === expected ? "pass" : "fail",
          detail: "HTTP " + actual + " (expected " + expected + ")"
        }
      }
      const valid = accept(await documentJson(response, expected), response.headers)
      return {
        at,
        status: valid ? "pass" : "fail",
        detail: "HTTP " + actual + (valid ? " · response verified" : " · unexpected response")
      }
    }
  }
}

/** Point-in-time evidence. A refresh of a document keeps the producer's clock. */
export function recorded(info: About, obtain: (signal: AbortSignal) => Promise<Receipt | undefined>): Source {
  return {
    ...info,
    async read(signal) {
      const receipt = await obtain(signal)
      if (!receipt) throw new Error("Receipt missing")
      return receipt
    }
  }
}

export type Workflow = {
  readonly repository: string
  readonly file: string
  readonly branch: string
  readonly event: "push" | "workflow_dispatch"
  /** Inspect open work or a completed window separately from release qualification. */
  readonly activity?: "queued" | "in_progress" | "completed"
  /** For activity reads only. Include up to five matching attempts, newest first. Defaults to one. */
  readonly activityLimit?: number
  /** Completed history only. Check one cancellation per attempt for an exact timeout notice. */
  readonly timeoutStep?: string
  /** Host-owned labels. Never copy arbitrary job names or log content into a response. */
  readonly steps?: ReadonlyArray<string>
  /** Exact matrix job names approved for display, independent of step names. */
  readonly jobs?: ReadonlyArray<string>
  /** Append a reviewed active step and its own elapsed minutes to a running job link. */
  readonly runningSteps?: boolean
  /** Show these completed failures first, in order. Names must also be in jobs. */
  readonly failurePriority?: ReadonlyArray<string>
  /** Latest run only. Require one successful job per exact name, even on green push runs. */
  readonly requiredJobs?: ReadonlyArray<string>
  /** Separate first-attempt speed check. Require an exact job roster and a strictly shorter wall time. */
  readonly budgetSeconds?: number
}

const positive = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) > 0
const failed = (v: unknown) =>
  v === "failure" || v === "timed_out" || v === "action_required" || v === "startup_failure"
const openStates = ["queued", "in_progress", "requested", "waiting", "pending"]
const otherResults = ["cancelled", "skipped", "stale", "neutral"]

// Only display a canonical GitHub UTC timestamp. Missing or future times
// leave the state visible without inventing a duration or exposing raw text.
function workflowTime(value: unknown, at: number): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value)) return
  const time = Date.parse(value)
  if (time <= at && new Date(time).toISOString() === value.slice(0, -1) + ".000Z") return time
}

// Cancellation may precede runner assignment or follow real work. A step
// that ran inside the job interval distinguishes those cases without
// assuming that a long cancellation was a timeout.
function jobStart(job: Record<string, unknown>, at: number): number {
  const start = workflowTime(job.started_at, at)
  if (start === undefined) return NaN
  if (job.status === "in_progress" || ["success", "failure", "timed_out", "neutral"].includes(String(job.conclusion))) {
    return start
  }
  const end = workflowTime(job.completed_at, at)
  if (job.conclusion !== "cancelled" || end === undefined || !Array.isArray(job.steps)) return NaN
  for (const step of job.steps) {
    if (
      !object(step) || step.status !== "completed" || (step.conclusion !== "success" && step.conclusion !== "failure")
    ) {
      continue
    }
    const observed = workflowTime(step.started_at, at)
    if (observed !== undefined && observed >= start && observed <= end) return start
  }
  return NaN
}

// Only a fixed provider diagnostic can supply a limit. Durations alone
// never establish a cause, and no annotation text enters a receipt.
function timeoutMinutes(page: unknown, elapsedMs: number): number | undefined {
  // A full page can hide another notice beyond the single allowed request.
  if (!Array.isArray(page) || page.length >= 100) return
  let limit: number | undefined
  for (const entry of page) {
    if (
      !object(entry) || entry.path !== ".github" || entry.annotation_level !== "failure" ||
      entry.start_line !== 1 || entry.end_line !== 1 || entry.title !== "" ||
      entry.raw_details !== "" || typeof entry.message !== "string"
    ) continue
    const match = /^The job has exceeded the maximum execution time of (?:([1-9]\d?)h)?(0|[1-5]?\d)m0s$/.exec(
      entry.message
    )
    if (!match) continue
    const minutes = Number(match[1] ?? 0) * 60 + Number(match[2])
    if (limit !== undefined || !minutes || minutes !== Math.floor(elapsedMs / 60000)) return
    limit = minutes
  }
  return limit
}

// Optional evidence must not cost the caller a validated job list, even
// when an injected transport or a stalled body ignores cancellation.
async function timeoutNotice(get: Get, path: string, signal: AbortSignal, elapsedMs: number) {
  const budget = AbortSignal.any([signal, AbortSignal.timeout(1500)])
  const expired = new Promise<undefined>((resolve) => {
    budget.addEventListener("abort", () => resolve(undefined), { once: true })
  })
  const read = async () => {
    const response = await get(path, budget)
    if (budget.aborted || response.redirected) {
      await response.body?.cancel()
      return
    }
    return timeoutMinutes(await documentJson(response, 200), elapsedMs)
  }
  return Promise.race([read(), expired])
}

// A job can outlive many steps. A step clock needs one unambiguous active
// step on that same job, even if only one of two labels would be visible.
function runningStep(raw: unknown, steps: ReadonlyArray<string>, start: number, at: number) {
  if (!Array.isArray(raw)) return
  const active = raw.filter((step) => object(step) && step.status === "in_progress")
  if (active.length !== 1) return
  const step = active[0]
  if (step.conclusion != null || step.completed_at != null) return
  const name = steps.find((value) => value === step.name)
  const time = workflowTime(step.started_at, at)
  if (name && time !== undefined && time >= start) return name + " · " + Math.floor((at - time) / 60000) + " min"
}

// Use the attempt endpoint. A rerun can change the outcome without changing
// the run ID or the revision. Untrusted names, URLs and annotations stay out.
function jobSummary(
  page: unknown,
  run: number,
  attempt: number,
  revision: string,
  steps: ReadonlyArray<string>,
  names: ReadonlySet<string>,
  priority: ReadonlyMap<string, number>,
  required: ReadonlySet<string>,
  at: number,
  history: boolean,
  runningSteps: boolean,
  timeout?: { readonly step: string; readonly prefix: string }
) {
  if (
    !object(page) || !Array.isArray(page.jobs) || !Number.isSafeInteger(page.total_count) ||
    page.jobs.length !== Math.min(50, Number(page.total_count))
  ) return
  const ids = new Set<number>()
  const failures: Array<number> = []
  const stopped: Array<{ id: number; label: string; check?: { path: string; elapsedMs: number } }> = []
  const failedSteps = new Map<number, string>()
  const additionalFailures = new Map<number, Set<string>>()
  const activeSteps = new Map<number, string>()
  const oldest = new Map<string, number>()
  // A queued job can already have a started_at equal to its creation time.
  // Use only actual starts. An invalid clock invalidates its entire minimum.
  const jobStarts: Array<number> = []
  const possibleStarts: Array<number> = []
  const queueEntries: Array<number> = []
  const timedJobs: Array<{ id: number; name: string; start: number; step?: string | undefined }> = []
  const openFailures = new Set<number>()
  const reviewedNames = new Map<number, string>()
  const unassigned = new Map<number, string>()
  const matrix = new Map<number, string>()
  const outcomes = new Map<string, string>()
  let passed = 0
  let openJobs = 0
  let running = 0
  let queued = 0
  for (const job of page.jobs) {
    if (
      !object(job) || job.run_id !== run || job.run_attempt !== attempt || job.head_sha !== revision ||
      !positive(job.id) || ids.has(job.id)
    ) return
    if (history && job.status !== "completed") return
    ids.add(job.id)
    if (job.status === "queued") queueEntries.push(workflowTime(job.created_at, at) ?? NaN)
    if (job.status === "in_progress" || (job.status === "completed" && job.conclusion !== "skipped")) {
      const start = jobStart(job, at)
      // A cancelled job with no steps could have started any time after
      // creation, or never. Bound its effect without claiming that it ran.
      if (job.conclusion === "cancelled" && Number.isNaN(start) && Array.isArray(job.steps) && !job.steps.length) {
        possibleStarts.push(workflowTime(job.created_at, at) ?? NaN)
      } else jobStarts.push(start)
    }
    if (typeof job.name === "string" && names.has(job.name)) reviewedNames.set(job.id, job.name)
    if (job.status === "completed") {
      if (failed(job.conclusion)) failures.push(job.id)
      else if (job.conclusion === "success") passed++
      else if (!otherResults.some((value) => job.conclusion === value)) return
    } else if (!openStates.some((value) => job.status === value) || job.conclusion != null) return
    else {
      openJobs++
      if (job.status === "in_progress") {
        running++
        const name = reviewedNames.get(job.id)
        const start = workflowTime(job.started_at, at)
        if (name && start !== undefined) {
          const step = runningSteps ? runningStep(job.steps, steps, start, at) : undefined
          timedJobs.push({ id: job.id, name, start, step })
        }
      } else if (job.status === "queued") queued++
    }
    // A job may be cancelled in the queue. Its timestamps alone describe
    // neither execution time nor why a runner did not take it.
    const noSteps = job.conclusion === "cancelled" && Array.isArray(job.steps) && !job.steps.length
    const noRunner = noSteps && job.runner_id === 0 && job.runner_name === "" ? "no runner recorded" : undefined
    if (noRunner) {
      unassigned.set(job.id, ["Cancelled job", reviewedNames.get(job.id), noRunner].filter(Boolean).join(" · "))
    }
    // The status and conclusion were checked above. Never infer a platform
    // from its position in the matrix or count duplicate names as independent proof.
    if (typeof job.name === "string" && required.has(job.name)) {
      const outcome = String(job.status === "completed" ? job.conclusion : job.status)
      outcomes.set(job.name, outcomes.has(job.name) ? "duplicate" : outcome)
      matrix.set(job.id, ["Required job", job.name, outcome, noRunner].filter(Boolean).join(" · "))
    }
    if (history && (failed(job.conclusion) || job.conclusion === "cancelled")) {
      const cancelled = job.conclusion === "cancelled"
      const step = Array.isArray(job.steps) &&
        job.steps.find((s) =>
          object(s) && s.status === "completed" && (cancelled ? s.conclusion === "cancelled" : failed(s.conclusion)) &&
          steps.some((label) => label === s.name)
        )
      const start = workflowTime(job.started_at, at)
      const end = workflowTime(job.completed_at, at)
      const duration = !noSteps && start !== undefined && end !== undefined && end >= start ?
        "job ran " + (end - start < 60000 ? "under 1" : Math.floor((end - start) / 60000)) + " min" :
        undefined
      const check = timeout && cancelled && step && step.name === timeout.step &&
          start !== undefined && end !== undefined && end > start &&
          job.check_run_url === timeout.prefix + job.id ?
        { path: timeout.prefix + job.id + "/annotations?per_page=100", elapsedMs: end - start } :
        undefined
      stopped.push({
        id: job.id,
        ...(check ? { check } : {}),
        label: [
          cancelled ? "Cancelled job" : "Failed job",
          step ? step.name : reviewedNames.get(job.id),
          duration ?? noRunner
        ]
          .filter(Boolean).join(" · ")
      })
    }
    if (Array.isArray(job.steps)) {
      for (const step of job.steps) {
        if (!object(step)) continue
        const label = steps.find((value) => value === step.name)
        // A gate can fail while later steps continue collecting evidence.
        // Keep the job open and its link available until GitHub concludes it.
        if (job.status === "in_progress" && step.status === "completed" && failed(step.conclusion)) {
          openFailures.add(job.id)
          if (label && !failedSteps.has(job.id)) failedSteps.set(job.id, label)
        } else if (label && failed(job.conclusion) && failed(step.conclusion)) {
          const primary = failedSteps.get(job.id)
          if (!primary) failedSteps.set(job.id, label)
          else if (label !== primary && step.status === "completed") {
            let additional = additionalFailures.get(job.id)
            if (!additional) additionalFailures.set(job.id, additional = new Set())
            additional.add(label)
          }
        } else if (label && job.status === "in_progress" && step.status === "in_progress" && step.conclusion == null) {
          const name = label + " running"
          activeSteps.set(job.id, name)
          const time = workflowTime(step.started_at, at)
          if (time !== undefined) oldest.set(name, Math.min(oldest.get(name) ?? time, time))
        }
      }
    }
  }
  const total = Number(page.total_count)
  const counts = ids.size === 0 ?
    "No jobs reported" :
    (total > ids.size ? "First " + ids.size + " of " + total : total + (total === 1 ? " job" : " jobs")) +
    " · " + passed + " passed, " + failures.length + " failed, " + openJobs + " open, " +
    (ids.size - passed - failures.length - openJobs) + " other"
  // Attribute each completed failure to its first recognized failing step.
  // A failed step in a still-running job belongs only to the open-job link.
  const groups = new Map<string, number>()
  let unnamed = 0
  for (const id of failures) {
    const step = failedSteps.get(id)
    if (step) groups.set(step, (groups.get(step) ?? 0) + 1)
    else unnamed++
  }
  const breakdown = [...groups].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1))
    .map(([step, count]) => count + " × " + step)
  if (unnamed) breakdown.push(unnamed + " × [unclassified]")
  const grouped = failures.length > 1 && groups.size ? "Failed jobs by step — " + breakdown.join(" | ") : undefined
  const failureLabel = (id: number) => {
    const step = failedSteps.get(id)
    return step ? step + " failed" : undefined
  }
  // A status watcher can finish before the operation it reports. Keep ties
  // and unranked jobs in API order. Open work remains a separate signal.
  if (priority.size) {
    const rank = (id: number) => priority.get(reviewedNames.get(id) ?? "") ?? priority.size
    failures.sort((a, b) => rank(a) - rank(b))
  }
  const firstOpenFailure = openFailures.values().next().value
  const first = failures[0] ?? firstOpenFailure
  const open = firstOpenFailure === undefined ? undefined : {
    id: firstOpenFailure,
    label: failureLabel(firstOpenFailure) ?? "Step failed in open job"
  }
  // Do not place a step from a different job beside the primary link.
  const labels = first === undefined ? [...new Set(activeSteps.values())] : [
    first === open?.id ? open.label : failureLabel(first),
    activeSteps.get(first)
  ].filter((s): s is string => s !== undefined)
  const waiting = openJobs - running - queued
  const activity = openJobs === 0 ?
    undefined :
    "Open jobs " + running + " running, " + queued + " queued" + (waiting ? ", " + waiting + " waiting or pending" : "")
  // Group parallel matrix jobs by the configured label. Never attach a
  // different job's timing to a failure link.
  const visible = labels.slice(0, 2).map((label) => {
    const start = first === undefined ? oldest.get(label) : undefined
    if (start === undefined) return label
    const elapsed = Math.floor((at - start) / 60000)
    return label + " since " + new Date(start).toISOString().replace(".000Z", "Z") + " (" + elapsed + " min)"
  })
  const links = [...failures, ...openFailures].map((id) => ({
    id,
    label: [
      openFailures.has(id) ? "Failed step in open job" : "Failed job",
      reviewedNames.get(id),
      failedSteps.get(id)
    ].filter(Boolean).join(" · ")
  }))
  for (const [id, label] of unassigned) links.push({ id, label })
  for (const [id, label] of matrix) {
    const step = failureLabel(id)
    if (step || openFailures.has(id)) {
      const full = label + " · " + (step ?? "Step failed")
      matrix.set(id, full.length <= 160 ? full : label + " · Step failed")
    }
  }
  const intervals = required.size === 0 ? [] : page.jobs.map((job) => ({
    id: Number(job.id),
    name: required.has(job.name) ? String(job.name) : "",
    outcome: job.status === "in_progress" && job.completed_at != null ? undefined : outcomes.get(job.name),
    start: jobStart(job, at),
    end: workflowTime(job.completed_at, at) ?? NaN
  }))
  const verified = [...outcomes.values()].filter((status) => status === "success").length
  return {
    stopped,
    timedJobs,
    intervals,
    earliestPossible: Math.min(...possibleStarts),
    firstStart: ids.size === total && jobStarts.length ? Math.min(...jobStarts) : undefined,
    oldestQueued: ids.size === total && queueEntries.length ? Math.min(...queueEntries) : undefined,
    matrix,
    progress: required.size ?
      "Required jobs " + (ids.size === total ? verified + "/" + required.size + " passed" : "incomplete") :
      undefined,
    clean: verified === required.size && passed > 0 && ids.size === total &&
      page.jobs.every((job) => job.conclusion === "success" || job.conclusion === "skipped"),
    links,
    first,
    counts,
    activity,
    grouped,
    additional: first === undefined ? undefined : additionalFailures.get(first),
    extra: open?.id !== first ? open : undefined,
    labels: visible
  }
}

const workflowLocation = (repository: string, file: string, branch: string) =>
  typeof repository === "string" && typeof file === "string" && typeof branch === "string" &&
  /^[\w-]{1,39}\/[\w-][\w.-]{0,99}$/.test(repository) && /^[\w-][\w.-]{0,90}\.ya?ml$/.test(file) &&
  /^[\w-][\w./-]{0,149}$/.test(branch)

/**
 * Do recent pushes get a result? This is a workflow trend, never a
 * qualification receipt. GitHub's run_started_at can precede any job.
 * Verify cancelled jobs against their exact attempt, even for a rerun.
 */
export function githubPushHistory(
  info: Omit<About, "url">,
  get: Get,
  config: Pick<Workflow, "repository" | "file" | "branch">,
  now = Date.now
): Source {
  const { repository, file, branch } = config
  if (!workflowLocation(repository, file, branch)) throw new TypeError("Invalid workflow selector")
  const api = "https://api.github.com/repos/" + repository + "/actions"
  const route = "/workflows/" + file
  const url = api + route + "/runs?branch=" + encodeURIComponent(branch) + "&per_page=10&event=push"
  return recorded({ ...info, url: "https://github.com/" + repository + "/actions" + route }, async (signal) => {
    const page = await documentJson(await get(url, signal), 200)
    const at = now()
    if (
      !object(page) || !Array.isArray(page.workflow_runs) ||
      (page.total_count !== 0 && !positive(page.total_count)) ||
      page.workflow_runs.length !== Math.min(10, page.total_count)
    ) return
    if (!page.workflow_runs.length) return { at, status: "partial", detail: "No push runs reported" }

    const seen = new Set<number>()
    const runs = []
    let previous = at
    for (const row of page.workflow_runs) {
      if (
        !object(row) || !object(row.repository) || row.repository.full_name !== repository ||
        !object(row.head_repository) || row.head_repository.full_name !== repository ||
        row.path !== ".github/workflows/" + file || row.head_branch !== branch || row.event !== "push" ||
        !positive(row.id) || seen.has(row.id) || !positive(row.run_attempt) ||
        typeof row.head_sha !== "string" || !/^[a-f0-9]{40}$/.test(row.head_sha)
      ) return
      const created = workflowTime(row.created_at, at)
      if (created === undefined || created > previous) return
      previous = created
      seen.add(row.id)
      const done = row.status === "completed"
      const outcome = done ? row.conclusion : row.status
      if (
        typeof outcome !== "string" || (done
          ? outcome !== "success" && !failed(outcome) && !otherResults.includes(outcome)
          : !openStates.includes(outcome) || row.conclusion !== null)
      ) return
      runs.push({ id: row.id, attempt: row.run_attempt, sha: row.head_sha, created, outcome, done, jobs: "" })
    }

    const cancelled = runs.filter((r) => r.outcome === "cancelled")
    // Validate the entire window before constructing any secondary URL.
    // Bound fan-out, preserve order, and never infer zero from a failed read.
    let cursor = 0
    const inspect = async () => {
      while (!signal.aborted && cursor < cancelled.length) {
        const run = cancelled[cursor++]!
        run.jobs = "job count unknown"
        try {
          const path = "/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=1"
          const data = await documentJson(await get(api + path, signal), 200)
          if (!object(data) || !Array.isArray(data.jobs)) continue
          if (data.total_count === 0 && !data.jobs.length) run.jobs = "no jobs listed"
          const job = data.jobs[0]
          if (
            positive(data.total_count) && data.jobs.length === 1 && object(job) &&
            positive(job.id) && job.run_id === run.id && job.run_attempt === run.attempt && job.head_sha === run.sha
          ) {
            run.jobs = "jobs listed"
          }
        } catch {
          // Preserve the observed cancellation without disclosing provider errors.
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(3, cancelled.length) }, inspect))
    if (signal.aborted) return
    const successes = runs.filter((r) => r.outcome === "success").length
    const failures = runs.filter((r) => failed(r.outcome)).length
    const open = runs.filter((r) => !r.done)
    const other = runs.length - successes - failures - cancelled.length - open.length
    const age = (created: number) => Math.floor((at - created) / 1000)
    const count = (jobs: string) => cancelled.filter((r) => r.jobs === jobs).length
    const detail = [
      runs.length + " push runs · latest attempt per run",
      successes + " successful, " + failures + " failed, " + open.length + " open, " + other + " other",
      cancelled.length + " cancelled" + (cancelled.length
        ? " (" + count("no jobs listed") + " with no jobs listed, " + count("jobs listed") +
          " with jobs listed, " + count("job count unknown") + " unknown)" :
        ""),
      ...open.length ? ["Oldest open run created " + age(open[open.length - 1]!.created) + "s ago"] : []
    ].join(" · ")
    return {
      at,
      status: successes === runs.length
        ? "pass"
        : failures || cancelled.length
        ? "fail"
        : other
        ? "partial"
        : "pending",
      detail,
      references: runs.map((r) => ({
        label: "Run " + r.id + " · " + r.sha.slice(0, 10) + " · " + r.outcome + (r.jobs ? " · " + r.jobs : ""),
        path: "/" + repository + "/actions/runs/" + r.id + "/attempts/" + r.attempt
      }))
    }
  })
}

/**
 * Observe one workflow. Job evidence can reveal failure while the overall
 * run is queued. Only a completed successful workflow can pass a release gate.
 */
export function githubWorkflow(
  info: Omit<About, "url">,
  get: Get,
  config: Workflow,
  now = Date.now
): Source {
  const { repository, file, branch, event, activity, activityLimit = 1, timeoutStep, budgetSeconds } = config
  if (
    [config.steps, config.jobs, config.requiredJobs, config.failurePriority].some((list) =>
      list !== undefined && !Array.isArray(list)
    )
  ) {
    throw new TypeError("Invalid workflow selector")
  }
  const runningSteps = config.runningSteps ?? false
  if (config.runningSteps !== undefined && typeof config.runningSteps !== "boolean") {
    throw new TypeError("Invalid workflow selector")
  }
  const steps = [...(config.steps ?? [])]
  const names = new Set(config.jobs)
  const priority = new Map((config.failurePriority ?? []).map((name, i) => [name, i] as const))
  if (
    priority.size !== (config.failurePriority?.length ?? 0) || [...priority.keys()].some((name) => !names.has(name))
  ) {
    throw new TypeError("Invalid workflow selector")
  }
  const required = new Set(config.requiredJobs)
  if (
    !workflowLocation(repository, file, branch) || !["push", "workflow_dispatch"].includes(event) ||
    (activity !== undefined && activity !== "queued" && activity !== "in_progress" && activity !== "completed") ||
    (timeoutStep !== undefined && (activity !== "completed" || !steps.includes(timeoutStep))) ||
    !positive(activityLimit) || activityLimit > 5 || (!activity && activityLimit !== 1) ||
    (budgetSeconds !== undefined && (!positive(budgetSeconds) || budgetSeconds > 604800 || !required.size)) ||
    (config.requiredJobs !== undefined &&
      (activity !== undefined || !required.size || required.size > 50 ||
        required.size !== config.requiredJobs.length)) ||
    [...steps, ...names, ...required].some((s) =>
      typeof s !== "string" || !s.trim() || !/^[\w .(),%/+-]{1,64}$/.test(s)
    )
  ) throw new TypeError("Invalid workflow selector")
  const repo = "https://github.com/" + repository
  const base = "https://api.github.com/repos/" + repository
  const api = base + "/actions"
  const timeout = timeoutStep ? { step: timeoutStep, prefix: base + "/check-runs/" } : undefined
  const path = "/workflows/" + file
  const url = api + path + "/runs?branch=" + encodeURIComponent(branch) + "&per_page=" + activityLimit + "&event=" +
    event +
    (activity ? "&status=" + activity : "")
  return recorded({ ...info, url: repo + "/actions" + path }, async (signal) => {
    const started = now()
    const page = await documentJson(await get(url, signal))
    const at = now()
    if (!object(page) || !Array.isArray(page.workflow_runs)) return
    const history = activity === "completed"
    if (activity && page.total_count === 0 && !page.workflow_runs.length) {
      if (history) return { at, status: "partial", detail: "No completed runs reported" }
      return { at, status: "pass", detail: activity === "queued" ? "No queued runs reported" : "No runs in progress" }
    }
    if (activity && !positive(page.total_count)) return
    const expected = activity ? Math.min(activityLimit, Number(page.total_count)) : 1
    if (page.workflow_runs.length !== expected) return
    // Validate the whole selected page before making any job request. Never
    // attach an attempt from another branch, repository or event to this view.
    const runs = []
    const seen = new Set<number>()
    for (const row of page.workflow_runs) {
      if (
        !object(row) || !object(row.head_repository) ||
        row.head_repository.full_name !== repository || row.path !== ".github/workflows/" + file ||
        row.head_branch !== branch || row.event !== event || !positive(row.id) || seen.has(row.id) ||
        typeof row.head_sha !== "string" || !/^[a-f0-9]{40}$/.test(row.head_sha) ||
        (activity && row.status !== activity) ||
        (activity && !history && row.conclusion != null) ||
        (history && row.conclusion !== "success" && !failed(row.conclusion) &&
          !otherResults.some((s) => s === row.conclusion)) ||
        ((history || activityLimit > 1) && !positive(row.run_attempt))
      ) return
      seen.add(row.id)
      runs.push({
        id: row.id,
        subject: row.head_sha,
        created: workflowTime(row.created_at, at),
        updated: workflowTime(row.updated_at, at),
        inconsistent: row.status !== "completed" && row.conclusion != null,
        attempt: row.run_attempt,
        status: row.status,
        conclusion: row.conclusion
      })
    }
    const [row, ...others] = runs
    if (!row) return
    const { id, subject, attempt } = row
    const complete = row.status === "completed"
    const result = complete ? row.conclusion : row.status
    const success = complete && result === "success"
    // A reporting lane can fail under continue-on-error on a green dispatch.
    const inspectSuccess = success && (event === "workflow_dispatch" || required.size > 0)
    const inspectHistory = (outcome: unknown) =>
      failed(outcome) || outcome === "cancelled" || (event === "workflow_dispatch" && outcome === "success")
    const failure = complete && failed(result)
    const known = success || failure || (complete ? otherResults : openStates).some((s) => result === s)
    // Every attempt shares the same time budget. A missing job page cannot
    // erase the workflow list or another attempt's verified details.
    const linkLimit = Math.floor(50 / runs.length) - 1
    const elapsed = at - started
    const summaries: Array<ReturnType<typeof jobSummary>> = []
    const inspectJobs = history || inspectSuccess || failure || (!complete && known)
    if (elapsed < 5500 && positive(attempt) && inspectJobs && !signal.aborted) {
      const budget = Math.min(4000, Math.floor(7500 - elapsed))
      const detailSignal = AbortSignal.any([signal, AbortSignal.timeout(budget)])
      await Promise.all(runs.map(async (run, index) => {
        if (!positive(run.attempt) || (history && !inspectHistory(run.conclusion))) return
        try {
          const jobs = await get(
            api + "/runs/" + run.id + "/attempts/" + run.attempt + "/jobs?per_page=50",
            detailSignal
          )
          summaries[index] = jobSummary(
            await documentJson(jobs),
            run.id,
            run.attempt,
            run.subject,
            steps,
            names,
            priority,
            required,
            at,
            history || inspectSuccess,
            runningSteps,
            timeout
          )
          // Keep validated jobs if the optional lookup fails. Use the same
          // deadline, and only query jobs that will be linked in the answer.
          const job = summaries[index]?.stopped.slice(0, linkLimit).find((item) => item.check)
          if (job?.check && !detailSignal.aborted) {
            const minutes = await timeoutNotice(get, job.check.path, detailSignal, job.check.elapsedMs)
            if (minutes !== undefined && !detailSignal.aborted) {
              const label = job.label + " · timeout notice (" + minutes + " min limit)"
              if ((run.id + " · " + label).length <= 160) job.label = label
            }
          }
        } catch {
          if (signal.aborted) throw new Error("Workflow read cancelled")
        }
      }))
    }
    if (history) {
      // A window is context, never evidence that a particular release passed.
      // Reserve space for each attempt, even if the first has 50 failures.
      const references: Array<{ label: string; path: string }> = []
      const counts = new Map<string, number>()
      for (const [i, run] of runs.entries()) {
        const result = String(run.conclusion)
        counts.set(result, (counts.get(result) ?? 0) + 1)
        const root = "/" + repository + "/actions/runs/" + run.id
        const jobs = summaries[i]
        const stopped = jobs?.stopped ?? []
        const unavailable = inspectHistory(result) ? "Job detail unavailable" : undefined
        const label = [
          "Run " + run.id,
          run.subject.slice(0, 10),
          result,
          jobs?.counts ?? unavailable,
          stopped.length > linkLimit ? linkLimit + " of " + stopped.length + " job links" : undefined
        ].filter(Boolean).join(" · ")
        references.push({ label, path: root + "/attempts/" + run.attempt })
        for (const job of stopped.slice(0, linkLimit)) {
          references.push({ label: run.id + " · " + job.label, path: root + "/job/" + job.id })
        }
      }
      const size = runs.length === page.total_count ? String(runs.length) : runs.length + " of " + page.total_count
      const scope = size + " completed " + (page.total_count === 1 ? "run" : "runs")
      const outcomes = [...counts].map(([result, n]) => n + " " + result)
      return { at, status: "partial", detail: [scope, ...outcomes].join(" · "), references }
    }
    const summary = summaries[0]
    if (budgetSeconds !== undefined) {
      const path = "/" + repository + "/actions/runs/" + id
      const target = "under " + budgetSeconds + "s"
      const label = known ? String(result) : "unverified"
      const receipt = (
        status: Receipt["status"],
        finding: string,
        timing: ReadonlyArray<string>,
        links: ReadonlyArray<{ label: string; id: number }> = []
      ): Receipt => ({
        at,
        subject,
        status,
        detail: [finding + " · " + target, "Run " + id + " " + label, ...timing].join(" · "),
        references: [
          { label: "Workflow run " + id, path: path + (positive(attempt) ? "/attempts/" + attempt : "") },
          ...links.map(({ label, id }) => ({ label, path: path + "/job/" + id }))
        ]
      })
      const created = row.created
      if (attempt !== 1 || created === undefined || !known || row.inconsistent) {
        return receipt("partial", "Timing unknown", ["First attempt and valid workflow times required"])
      }
      const limit = budgetSeconds * 1000
      const seconds = (ms: number) => Math.floor(ms / 1000) + "s"
      // Only configured, unambiguous job names may provide early evidence.
      // A failed step can still recover, so wait for a terminal job result.
      const broken = summary?.intervals.filter((job) => job.name && failed(job.outcome)).sort((a, b) => a.id - b.id)[0]
      if (!complete || !success || broken) {
        const running = complete ?
          undefined :
          summary?.intervals.filter((job) => job.name && job.outcome === "in_progress" && job.start >= created).sort((
            a,
            b
          ) => a.start - b.start || a.id - b.id)[0]
        const links = [
          ...(broken ? [{ label: "Failed job · " + broken.name, id: broken.id }] : []),
          ...(running ? [{ label: "Running job · " + running.name, id: running.id }] : [])
        ]
        const details = [
          summary?.counts ?? "Job detail unavailable",
          ...(broken ? ["Failed job · " + broken.name] : []),
          ...(running ? ["Running · " + running.name + " for " + seconds(at - running.start)] : [])
        ]
        // GitHub may give a queued job a started_at before any runner picks
        // it up. Use the validated clocks, and omit an ambiguous first start.
        const first = summary?.firstStart
        const updated = row.updated
        const validStarts = summary && first !== undefined && first >= created && first <= summary.earliestPossible &&
          summary.intervals.every((job) => {
            if (!job.name || !job.outcome || job.outcome === "duplicate") return false
            if (job.outcome === "in_progress") return !complete && job.start >= created
            if (job.outcome === "success" || failed(job.outcome)) {
              return job.start >= created && job.end >= job.start &&
                (!complete || (updated !== undefined && job.end <= updated))
            }
            return true
          })
        if (validStarts) {
          details.push("first job after " + seconds(first - created))
          if (!complete) details.push(seconds(at - first) + " since first start")
        }
        const queued = summary?.oldestQueued
        if (!complete && queued !== undefined && queued >= created) {
          details.push("oldest queued job " + seconds(at - queued))
        }
        // A failure is still useful timing evidence. Require an unambiguous
        // complete roster before claiming when the last job finished.
        if (
          complete && validStarts &&
          summary.intervals.length === required.size &&
          summary.intervals.every((job) => job.outcome === "success" || failed(job.outcome))
        ) {
          const last = Math.max(...summary.intervals.map((job) => job.end))
          details.push("last job finished at " + seconds(last - created))
        }
        if (complete) {
          return receipt(
            failure || broken ? "fail" : "partial",
            broken ? "Required job failed" : "No successful run",
            details,
            links
          )
        }
        const late = at - created >= limit
        return receipt(
          late || broken ? "fail" : "pending",
          late ? "Target missed" : broken ? "Required job failed" : "Still open",
          ["age " + seconds(at - created), ...details],
          links
        )
      }
      // A small or incomplete matrix must never appear to be a speedup.
      if (
        !summary?.clean || summary.intervals.length !== required.size ||
        !summary.intervals.every((job) => job.name && job.start >= created && job.end >= job.start)
      ) {
        return receipt("partial", "Timing unknown", ["Need the complete passing job roster and valid clocks"])
      }
      const jobs = summary.intervals
      const first = Math.min(...jobs.map((j) => j.start))
      const last = Math.max(...jobs.map((j) => j.end))
      const longest = jobs.reduce((a, b) => a.end - a.start >= b.end - b.start ? a : b)
      // updated_at can include edits after completion. Bound the finish
      // between the last job and the update instead of treating it as exact.
      if (row.updated === undefined || row.updated < last) {
        return receipt("partial", "Timing unknown", ["Missing or inconsistent workflow update"])
      }
      const late = last - created >= limit
      const fast = row.updated - created < limit
      return receipt(
        late ? "fail" : fast ? "pass" : "partial",
        late ? "Target missed" : fast ? "Target met" : "Finish uncertain",
        [
          "first job after " + seconds(first - created),
          "last job finished at " + seconds(last - created),
          "updated at " + seconds(row.updated - created),
          "longest " + longest.name + " " + seconds(longest.end - longest.start)
        ],
        [{ label: "Longest job", id: longest.id }]
      )
    }
    const root = repo + "/actions/runs/" + id
    const link = summary?.first ?
      root + "/job/" + summary.first :
      positive(attempt)
      ? root + "/attempts/" + attempt
      : root
    const base = "Run " + id + " on " + subject.slice(0, 10) + " · " + (known ? String(result) : "unverified")
    const scope = activity && positive(page.total_count) && page.total_count > 1 ?
      ["Newest of " + page.total_count + " matching runs"] :
      []
    const detail = [
      base,
      ...scope,
      ...(summary ? [summary.counts] : !complete || failure || inspectSuccess ? ["Job detail unavailable"] : [])
    ]
    if (summary?.progress) detail.push(summary.progress)
    for (const label of summary?.labels ?? []) {
      if ([...detail, label, link].join(" · ").length <= 512) detail.push(label)
    }
    detail.push(link)
    if (summary?.extra) {
      const extra = summary.extra.label + " · " + root + "/job/" + summary.extra.id
      if ([...detail, extra].join(" · ").length <= 512) detail.push(extra)
    }
    // Preserve the primary and secondary failure links under the detail limit.
    if (summary?.activity && [...detail, summary.activity].join(" · ").length <= 512) {
      detail.splice(1, 0, summary.activity)
    }
    // All groups must fit together. Never truncate counts or displace links.
    if (summary?.grouped && [...detail, summary.grouped].join(" · ").length <= 512) {
      detail.push(summary.grouped)
    }
    // A job may run independent checks even after one fails. Spend only
    // remaining space on further reviewed failures from the linked job.
    // Matrix counts and references still attribute each job exactly once.
    for (const name of summary?.additional ?? []) {
      const label = name + " failed"
      if ([...detail, label].join(" · ").length > 512) break
      detail.splice(detail.indexOf(link), 0, label)
    }
    // Keep the newest run's failures first. A sibling's job counts and
    // outcome never enter the primary run's summary or release decision.
    const links = inspectSuccess ? summary?.stopped : summary?.links
    // Keep failures first and emit only one link per job, including when
    // a required job failed. Both sets come from the same bounded page.
    const labels = new Map(links?.map((job) => [job.id, job.label] as const))
    for (const [job, label] of summary?.matrix ?? []) labels.set(job, label)
    const references = [...labels].map(([job, label]) => ({
      label,
      path: "/" + repository + "/actions/runs/" + id + "/job/" + job
    }))
    for (const [i, other] of others.entries()) {
      if (references.length >= 50) break
      const jobs = summaries[i + 1]
      const prefix = (activity === "queued" ? "Also queued" : "Also running") + " · " + other.subject.slice(0, 10)
      const step = jobs?.labels[0] ??
        (jobs?.first ? "Job failed" : jobs?.counts ?? "Job detail unavailable")
      references.push({
        label: prefix + " · " + step,
        path: "/" + repository + "/actions/runs/" + other.id + "/attempts/" + other.attempt
      })
    }
    // Show the longest observed jobs even when another shard already failed.
    // Keep existing links and never attach a job duration to a step or sibling run.
    if (summary && !complete && known) {
      const running = summary.timedJobs.filter((job) => !labels.has(job.id))
        .sort((a, b) => a.start - b.start || a.id - b.id)
      for (const job of running.slice(0, Math.min(3, 50 - references.length))) {
        const label = "Running job · " + job.name + " · " + Math.floor((at - job.start) / 60000) + " min"
        const timed = job.step ? label + " · " + job.step : label
        references.push({
          label: timed.length <= 160 ? timed : label,
          path: "/" + repository + "/actions/runs/" + id + "/job/" + job.id
        })
      }
    }
    // GitHub retains the original creation time on reruns. Attach this clock
    // only to the first attempt, without displacing any job or failure link.
    if (!complete && known && attempt === 1 && row.created !== undefined && references.length < 50) {
      const minutes = (ms: number) => Math.floor(ms / 60000) + " min"
      const parts = ["Workflow age", minutes(at - row.created)]
      if (summary?.firstStart !== undefined && summary.firstStart >= row.created) {
        const earliest = Math.min(summary.firstStart, summary.earliestPossible)
        const delay = minutes(summary.firstStart - row.created)
        if (earliest >= row.created && minutes(earliest - row.created) === delay) {
          parts.push("First job after " + delay)
        }
      }
      if (summary?.oldestQueued !== undefined && summary.oldestQueued >= row.created) {
        parts.push("Oldest queued job " + minutes(at - summary.oldestQueued))
      }
      references.push({ label: parts.join(" · "), path: "/" + repository + "/actions/runs/" + id + "/attempts/1" })
    }
    return {
      at,
      subject,
      // Preserve the official conclusion in the detail. An advisory failure
      // warrants review without declaring the workflow itself failed.
      status: inspectSuccess && !summary?.clean ? "partial" : success ? "pass" : failure ? "fail" : "pending",
      detail: detail.join(" · "),
      ...(references.length ? { references } : {})
    }
  })
}

/** Compare a reviewed release manifest with the public npm registry, independently of any workflow. */
export function npmRollout(
  info: About,
  get: Get,
  release: {
    version: string
    tag: string
    packages: ReadonlyArray<{ name: string; integrity: string }>
  },
  now = Date.now
): Source {
  const { version: target, tag, packages } = release
  if (
    typeof target !== "string" || !version(target) || typeof tag !== "string" || !/^[a-z][a-z0-9-]{0,31}$/.test(tag) ||
    !Array.isArray(packages) || !packages.length || packages.length > 500
  ) throw new TypeError("Invalid npm rollout")
  const seen = new Set<string>()
  const entries = Array.from(packages, ({ name, integrity }) => {
    if (
      typeof name !== "string" || name.length > 214 || !registryTarget(name, tag) || seen.has(name) ||
      typeof integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(integrity)
    ) throw new TypeError("Invalid npm rollout package")
    seen.add(name)
    return { name, integrity, url: "https://registry.npmjs.org/" + name.replace("/", "%2f") }
  })
  return {
    ...info,
    async read(signal) {
      const at = now()
      const total = entries.length
      const groups: Record<"mismatch" | "missing" | "unknown" | "waiting", Array<number>> = {
        mismatch: [],
        missing: [],
        unknown: [],
        waiting: []
      }
      let latest = 0, selected = 0, matching = 0, cursor = 0
      // One packument per name keeps tags and versions from the same observation.
      async function check(index: number) {
        const { name, integrity, url } = entries[index]!
        const response = await get(url, signal)
        if (response.redirected || response.headers.has("content-range") || response.status === 404) {
          await response.body?.cancel()
          if (response.redirected || response.headers.has("content-range")) {
            throw new Error("Incomplete registry response")
          }
          return "missing"
        }
        const doc = await documentJson(response, 200)
        if (!object(doc) || doc.name !== name || !object(doc.versions) || !object(doc["dist-tags"])) return "unknown"
        const tags = doc["dist-tags"]
        for (const key of [tag, "latest"]) {
          const value = tags[key]
          if (Object.hasOwn(tags, key) && (typeof value !== "string" || !version(value))) return "unknown"
        }
        if (tags.latest === target) latest++
        if (tags[tag] === target) selected++
        const pkg = doc.versions[target]
        if (!Object.hasOwn(doc.versions, target)) return "missing"
        if (
          !object(pkg) || pkg.name !== name || pkg.version !== target || !object(pkg.dist) ||
          typeof pkg.dist.integrity !== "string" || !pkg.dist.integrity
        ) return "unknown"
        if (pkg.dist.integrity !== integrity) return "mismatch"
        matching++
        if (tags[tag] !== target) return "waiting"
      }
      async function worker() {
        while (cursor < total) {
          signal.throwIfAborted()
          const index = cursor++
          try {
            const issue = await check(index)
            if (issue) groups[issue].push(index)
          } catch {
            signal.throwIfAborted()
            groups.unknown.push(index)
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(6, total) }, worker))
      signal.throwIfAborted()
      const { mismatch, missing, unknown, waiting } = groups
      if (unknown.length === total) throw new Error("Registry unavailable")
      const status = mismatch.length || missing.length
        ? "fail"
        : unknown.length
        ? "partial"
        : waiting.length
        ? "pending"
        : "pass"
      const detail = [
        target,
        "integrity " + matching + "/" + total,
        tag + " " + selected + "/" + total,
        ...(tag === "latest" ? [] : ["latest " + latest + "/" + total]),
        "missing " + missing.length,
        "mismatch " + mismatch.length,
        "unknown " + unknown.length
      ]
      const first = Object.entries(groups).find(([, indexes]) => indexes.length)
      if (first) detail.push(first[0] + " " + entries[Math.min(...first[1])]!.name.slice(0, 120))
      return { at, status, detail: detail.join(" · "), subject: target }
    }
  }
}
