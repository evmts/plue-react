/**
 * A read-only MCP tool for operational evidence. The host constructs a reader
 * from the sources the caller may see. A question can select a view, never a
 * URL, shell command, credential, database key or a new scope.
 */
type Reference = { readonly label: string; readonly path: string }

export type Receipt = {
  /** Time of the evidence, not the time a cache or document was read. */
  readonly at: number
  readonly status: "pass" | "fail" | "pending" | "partial"
  /** Short, public-to-this-scope statement supplied by a trusted adapter. */
  readonly detail: string
  /** Identity to compare, e.g. the complete revision or artifact digest. */
  readonly subject?: string
  /** Optional same-origin proof links. The host supplies labels and absolute paths. */
  readonly references?: ReadonlyArray<Reference>
}

export type Source = {
  readonly id: string
  readonly label: string
  readonly owner: string
  readonly url: string
  readonly ttlMs: number
  readonly read: (signal: AbortSignal) => Promise<Receipt>
  readonly next?: string
}

export type Topic = {
  readonly label: string
  readonly required: ReadonlyArray<string>
  /** Every member of a group must have the same nonempty subject. */
  readonly match?: ReadonlyArray<ReadonlyArray<string>>
  /** Count passing rows only against the first source of each match group, a fresh reference. */
  readonly countMatched?: boolean
}

export type History = {
  readonly blocked?: (id: string) => boolean
  readonly markIssue?: (id: string, blocked: boolean) => void
  readonly last: (id: string) => Receipt | undefined
  readonly record: (id: string, receipt: Receipt) => void
}

export type Overview = {
  readonly label: string
  /** Distinct ordinary topics. Each keeps its own verdict and identity checks. */
  readonly topics: ReadonlyArray<string>
}

type Options = {
  readonly overviews?: Readonly<Record<string, Overview>>
  readonly sources: ReadonlyArray<Source>
  readonly topics: Readonly<Record<string, Topic>>
  readonly now?: () => number
  /** A synchronous host store, partitioned by scope and configuration version. */
  readonly history?: History
  readonly timeoutMs?: number
}

type Issue = "timeout" | "unavailable" | "invalid" | "older" | "conflict" | "stale"
type Observation = { readonly receipt?: Receipt; readonly issue?: Issue }

const validKey = (value: string) => /^[a-z][a-z0-9_-]{0,63}$/.test(value)
const plain = (value: unknown, max: number): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\p{Cc}\p{Cf}]/u.test(value)

function validReferences(refs: ReadonlyArray<Reference>): boolean {
  if (!Array.isArray(refs) || !refs.length || refs.length > 50) return false
  const paths = new Set<string>()
  for (const ref of refs) {
    if (
      !ref || !plain(ref.label, 160) || !plain(ref.path, 256) ||
      !/^(?:\/[\w.-]+)+$/.test(ref.path) || ref.path.split("/").some((part: string) => part === "." || part === "..") ||
      paths.has(ref.path)
    ) return false
    paths.add(ref.path)
  }
  return true
}

function validReceipt(value: Receipt | undefined, now: number): value is Receipt {
  return value !== undefined && value !== null && Number.isSafeInteger(value.at) && value.at > 0 && value.at <= now &&
    ["pass", "fail", "pending", "partial"].includes(value.status) && plain(value.detail, 512) &&
    (value.subject === undefined || plain(value.subject, 160)) &&
    (value.references === undefined || validReferences(value.references))
}

function memory(): History {
  const entries = new Map<string, Receipt>()
  return { last: (id) => entries.get(id), record: (id, receipt) => entries.set(id, receipt) }
}

function same(a: Receipt, b: Receipt) {
  return a.status === b.status && a.detail === b.detail && a.subject === b.subject &&
    a.references?.length === b.references?.length &&
    (a.references ?? []).every((ref, i) =>
      ref.label === b.references?.[i]?.label && ref.path === b.references?.[i]?.path
    )
}

function validate(options: Options, sources: ReadonlyMap<string, Source>, timeoutMs: number) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 55_000) {
    throw new RangeError("Invalid source deadline")
  }
  if (sources.size !== options.sources.length || sources.size > 128) throw new RangeError("Invalid source roster")
  for (const source of sources.values()) {
    const link = new URL(source.url)
    if (
      !validKey(source.id) || !plain(source.label, 120) || !plain(source.owner, 120) ||
      !Number.isSafeInteger(source.ttlMs) || source.ttlMs < 1 || link.protocol !== "https:" ||
      link.username || link.password || link.search || (source.next !== undefined && !plain(source.next, 240))
    ) {
      throw new TypeError("Invalid evidence source")
    }
  }
  const entries = Object.entries(options.topics)
  if (entries.length < 1 || entries.length > 64) throw new RangeError("Invalid topic count")
  for (const [key, topic] of entries) {
    const ids = new Set(topic.required)
    if (
      !validKey(key) || !plain(topic.label, 120) || !ids.size || ids.size > 32 || ids.size !== topic.required.length ||
      topic.required.some((id) => !sources.has(id)) ||
      (topic.countMatched !== undefined && typeof topic.countMatched !== "boolean") ||
      (topic.countMatched && !topic.match?.length) ||
      topic.match?.some((group) =>
        group.length < 2 || new Set(group).size !== group.length || group.some((id) => !ids.has(id))
      )
    ) {
      throw new TypeError("Invalid topic or missing evidence source")
    }
  }
}

/** No raw exception or provider payload crosses the tool boundary. */
async function bounded(source: Source, timeoutMs: number): Promise<Observation> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<Observation>((resolve) => {
    timer = setTimeout(() => {
      resolve({ issue: "timeout" })
      controller.abort()
    }, timeoutMs)
  })
  const read = Promise.resolve().then(() => source.read(controller.signal)).then<Observation, Observation>(
    (receipt) => ({ receipt }),
    () => ({ issue: "unavailable" })
  )
  const result = await Promise.race([read, deadline])
  clearTimeout(timer)
  return result
}

function ageLabel(ms: number) {
  if (ms < 1_000) return ms + " ms"
  const seconds = Math.floor(ms / 1_000)
  const hours = Math.floor(seconds / 3_600)
  const minutes = Math.floor(seconds / 60) % 60
  return [hours && hours + "h", minutes && minutes + "m", seconds % 60 && seconds % 60 + "s"]
    .filter(Boolean).join(" ")
}

function project(source: Source, observation: Observation, now: number) {
  const { receipt, issue } = observation
  const quality = issue ?? (receipt && now - receipt.at >= source.ttlMs ? "stale" : undefined)
  const status = quality ?? receipt!.status
  // Only link fresh evidence. A failed refresh keeps the old explanation dated.
  const references = quality ? undefined : receipt?.references?.map(({ label, path }) => ({
    label,
    url: new URL(path, source.url).href
  }))
  return {
    id: source.id,
    label: source.label,
    owner: source.owner,
    url: source.url,
    status,
    observedAt: receipt ? new Date(receipt.at).toISOString() : null,
    ageMs: receipt ? now - receipt.at : null,
    ttlMs: source.ttlMs,
    detail: !receipt ? "No verified observation" : quality ? "Last known: " + receipt.detail : receipt.detail,
    ...(references ? { references } : {}),
    ...(receipt?.subject === undefined ? {} : { subject: receipt.subject }),
    ...(source.next && status !== "pass" ? { next: source.next } : {})
  }
}

function summarize(
  topic: Topic,
  observations: ReadonlyMap<string, Observation>,
  sources: ReadonlyMap<string, Source>,
  now: number
) {
  const evidence = topic.required.map((id) => project(sources.get(id)!, observations.get(id)!, now))
  const conflicts = (topic.match ?? []).filter((group) => {
    const subjects = group.map((id) => observations.get(id)?.receipt?.subject)
    return !subjects[0] || new Set(subjects).size !== 1
  }).map((group) => [...group])
  const failures = evidence.filter((item) => item.status === "fail")
  const gaps = evidence.filter((item) => item.status !== "pass" && item.status !== "fail")
  const verdict = failures.length ? "blocked" : conflicts.length || gaps.length ? "unknown" : "verified"
  // A good receipt can describe a different build. Keep the observation
  // intact and compute applicability separately for each decision.
  const excluded = new Set<string>()
  if (topic.countMatched) {
    const byId = new Map(evidence.map((row) => [row.id, row]))
    for (const group of topic.match!) {
      const reference = byId.get(group[0]!)!
      for (const id of group) {
        const row = byId.get(id)!
        if (
          row.status === "pass" &&
          (reference.status !== "pass" || !reference.subject || row.subject !== reference.subject)
        ) excluded.add(id)
      }
    }
  }
  const passed = evidence.length - failures.length - gaps.length - excluded.size
  const progress = topic.countMatched ? { passed, total: evidence.length, excluded: [...excluded] } : undefined
  const omitted = [...excluded].slice(0, 2).map((id) => sources.get(id)!.label).join(", ")
  // Overviews include only the first line. Explain why successful checks can
  // still be insufficient, without copying raw subjects or old details into it.
  const problems = [...failures, ...gaps]
  const reason = () => {
    if (problems.length) {
      const labels = problems.slice(0, 2).map((item) => item.label + " [" + item.status + "]")
      return labels.join(", ") + (problems.length > 2 ? " (+" + (problems.length - 2) + " more)" : "")
    }
    const group = conflicts[0]
    if (!group) return ""
    const subject = (id: string) => observations.get(id)?.receipt?.subject
    const missing = group.find((id) => !subject(id))
    if (missing) return sources.get(missing)!.label + " has no identifier"
    const first = group[0]!
    const other = group.find((id) => subject(id) !== subject(first))!
    return sources.get(first)!.label + " and " + sources.get(other)!.label + " report different identifiers"
  }
  const headline = [
    topic.label + " — " + verdict + " (" + passed + "/" + evidence.length + " checks passed)" +
    (verdict === "verified" ? "" : " · " + reason()) +
    (excluded.size
      ? " · No confirmed match for " + omitted + (excluded.size > 2 ? " (+" + (excluded.size - 2) + " more)" : "")
      : ""),
    ...conflicts.map((group) =>
      "Identity missing or different for " + group.map((id) => sources.get(id)!.label).join(", ")
    ),
    ...problems.map((item) => item.label + " [" + item.status + "] " + item.detail)
  ].join("\n")
  return {
    headline,
    verdict,
    asOf: new Date(now).toISOString(),
    conflicts,
    evidence,
    ...(progress ? { progress } : {})
  }
}

/** Create one reader per authorization boundary. Only healthy or explicitly
 * observed results can enter the cache. Refresh errors remain visible. */
export function createReader(options: Options) {
  const now = options.now ?? Date.now
  const timeoutMs = options.timeoutMs ?? 8_000
  const sources = new Map(options.sources.map((source) => [source.id, source]))
  validate(options, sources, timeoutMs)
  const topics = new Map(Object.entries(options.topics))
  const views = new Map<string, Overview & { readonly required: ReadonlyArray<string> }>()
  for (const [key, view] of Object.entries(options.overviews ?? {})) {
    if (
      !validKey(key) || topics.has(key) || !plain(view.label, 120) || !Array.isArray(view.topics) ||
      view.topics.length < 2 || view.topics.length > 8 || new Set(view.topics).size !== view.topics.length ||
      view.topics.some((id) => !topics.has(id))
    ) throw new TypeError("Invalid overview or missing topic")
    const required = [...new Set(view.topics.flatMap((id) => topics.get(id)!.required))]
    if (required.length > 40) throw new RangeError("Too many overview sources")
    views.set(key, { label: view.label, topics: [...view.topics], required })
  }
  if (topics.size + views.size > 64) throw new RangeError("Invalid topic count")
  const choices = [...topics, ...views]
  const history = options.history ?? memory()
  const inflight = new Map<string, Promise<Observation>>()
  const invalidated = new Set<string>()
  // An external store without persisted refresh failures is historical evidence only.
  const reusable = !options.history || Boolean(history.blocked && history.markIssue)
  function previous(id: string) {
    const receipt = history.last(id)
    return validReceipt(receipt, now()) ? receipt : undefined
  }
  async function load(source: Source): Promise<Observation> {
    const result = await bounded(source, timeoutMs)
    const last = previous(source.id)
    const next = result.receipt!
    const issue = result.issue ?? (!validReceipt(next, now()) ?
      "invalid"
      : last && last.at > next.at ?
      "older"
      : last && last.at === next.at && !same(last, next) ?
      "conflict"
      : undefined)
    if (issue) {
      invalidated.add(source.id)
      history.markIssue?.(source.id, true)
      return { issue, ...(last ? { receipt: last } : {}) }
    }
    // Persist only allowlisted fields. Never copy an adapter's raw result.
    const clean = {
      at: next.at,
      status: next.status,
      detail: next.detail,
      ...(next.references ? { references: next.references.map(({ label, path }) => ({ label, path })) } : {}),
      ...(next.subject === undefined ? {} : { subject: next.subject })
    }
    if (!last || next.at > last.at) history.record(source.id, clean)
    history.markIssue?.(source.id, false)
    invalidated.delete(source.id)
    return { receipt: clean }
  }
  function observe(id: string, refresh: boolean): Promise<Observation> {
    const pending = inflight.get(id)
    if (pending) return pending
    const source = sources.get(id)!
    if (reusable && !refresh && !invalidated.has(id) && !history.blocked?.(id)) {
      const last = previous(id)
      if (last && now() - last.at < source.ttlMs) return Promise.resolve({ receipt: last })
    }
    const job = load(source).finally(() => inflight.delete(id))
    inflight.set(id, job)
    return job
  }
  const tool = (name: string) => ({
    name,
    description: "Check current state with dated sources, owners and gaps. " +
      choices.map(([id, topic]) => id + " = " + topic.label).join(". "),
    inputSchema: {
      type: "object",
      properties: {
        topic: { type: "string", enum: choices.map(([key]) => key) },
        refresh: { type: "boolean", description: "Recheck sources even within their freshness window" }
      },
      required: ["topic"],
      additionalProperties: false
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  })
  async function call(input: unknown) {
    const error = (text: string) => ({ isError: true, content: [{ type: "text" as const, text }] })
    if (
      !input || typeof input !== "object" || Array.isArray(input) ||
      Object.keys(input).some((key) => key !== "topic" && key !== "refresh") ||
      !Object.hasOwn(input, "topic") || !("topic" in input) || typeof input.topic !== "string" ||
      ("refresh" in input && typeof input.refresh !== "boolean")
    ) return error("Invalid state question")
    const topic = topics.get(input.topic)
    const overview = views.get(input.topic)
    const selection = topic ?? overview
    if (!selection) return error("Unknown topic. Choose one of " + choices.map(([key]) => key).join(", "))
    const refresh = "refresh" in input && input.refresh === true
    try {
      const pairs = await Promise.all(selection.required.map(async (id) => [id, await observe(id, refresh)] as const))
      // Another topic can finish refreshing one source while we wait for its peers.
      // Reconcile all observations synchronously, including failed refreshes.
      const current = new Map(pairs)
      for (const [id, item] of pairs) {
        if (item.issue) continue
        const latest = previous(id)
        if (invalidated.has(id) || history.blocked?.(id)) {
          current.set(id, { ...item, issue: "unavailable" })
        } else if (latest && latest.at > item.receipt!.at) {
          current.set(id, { receipt: latest })
        }
      }
      // Take one clock reading after all shared observations have settled.
      const at = now()
      // A wall clock adjustment can put an earlier read ahead of the answer.
      for (const [id, item] of current) {
        if (item.receipt && item.receipt.at > at) current.set(id, { issue: "invalid" })
      }
      const result = topic ? summarize(topic, current, sources, at) : (() => {
        const decisions = overview!.topics.map((key) => {
          const member = topics.get(key)!
          const { headline, verdict, conflicts, progress } = summarize(member, current, sources, at)
          return {
            topic: key,
            headline,
            verdict,
            conflicts,
            required: [...member.required],
            ...(progress ? { progress } : {})
          }
        })
        return {
          headline: [overview!.label, ...decisions.map((d) => d.headline.split("\n")[0])].join("\n"),
          asOf: new Date(at).toISOString(),
          decisions,
          evidence: selection.required.map((id) => project(sources.get(id)!, current.get(id)!, at))
        }
      })()
      const conflicts = "decisions" in result
        ? result.decisions.flatMap((decision) =>
          decision.conflicts.map((group) => decision.topic + " identity missing or different: " + group.join(", "))
        )
        : []
      const answered = "Answered at " + result.asOf + " (UTC)"
      const lines = result.evidence.flatMap((item) => [
        [
          item.label + " [" + item.status + "] " + item.detail,
          item.subject,
          item.ageMs === null ? null : "Observed " + item.observedAt + " (" + ageLabel(item.ageMs) + " old)",
          item.owner,
          item.url,
          item.next
        ].filter(Boolean).join(" · "),
        ...(item.references ?? []).map((ref) => "  " + ref.label + " · " + ref.url)
      ])
      return {
        isError: false,
        structuredContent: result,
        content: [{ type: "text" as const, text: [result.headline, answered, ...conflicts, ...lines].join("\n") }]
      }
    } catch {
      return error("State unavailable. Recheck the evidence store.")
    }
  }
  return { tool, call }
}
