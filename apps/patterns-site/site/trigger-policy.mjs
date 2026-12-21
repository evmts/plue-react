// Pure trigger matching and publication policy. Nothing here reaches a
// network: publishing goes only through the service passed to each call.
import { binding, events, exportSkill, isTrigger, readDraft } from "./flow.mjs"

const record = value => !!value && typeof value === "object" && !Array.isArray(value)
const filled = value => typeof value === "string" && value.trim() !== ""
const branch = value => typeof value === "string" && value !== "" && value.length <= 255 && !/\s/.test(value)
const clock = /^([01]\d|2[0-3]):[0-5]\d$/
// Exactly what binding() emits: minute hour * * days, without leading zeros.
const cronRule = /^([1-5]?\d) (1?\d|2[0-3]) \* \* (\*|1-5|[0-6])$/
const onDay = (days, day) => days === "*" || (days === "1-5" ? day >= 1 && day <= 5 : Number(days) === day)

// Accepts a draft trigger block or an exported manifest row and returns a
// well-formed manifest row, or undefined. Malformed triggers match nothing.
function rule(trigger) {
  let row = trigger
  try {
    if (typeof row.on !== "string") {
      if (!isTrigger(row.kind) || (row.kind === "schedule" && !clock.test(row.time))) return
      row = binding({ name: "", trigger })
    }
  } catch {
    return
  }
  const branches = Array.isArray(row.branches) && row.branches.length > 0 && row.branches.every(branch)
  switch (row.on) {
    case "github.pull_request":
      return branches && Array.isArray(row.actions) && row.actions.length > 0 &&
        row.actions.every(action => typeof action === "string" && Object.hasOwn(events, action)) ? row : undefined
    case "github.push": return branches ? row : undefined
    case "cron": return typeof row.cron === "string" && cronRule.test(row.cron) && row.timezone === "UTC" ? row : undefined
    case "manual": return row
  }
}

// `*` stays within one path segment, `**` crosses segments, and every other
// character is literal. Linear table, so a hostile ref cannot stall matching.
function covers(glob, ref) {
  let at = Array.from({ length: ref.length + 1 }, (_, i) => i === 0)
  for (const part of glob.match(/\*\*|\*|[^*]/gs)) {
    const next = at.map(() => false)
    for (let i = 0; i <= ref.length; i++) {
      if (part === "**") next[i] = at[i] || (i > 0 && next[i - 1])
      else if (part === "*") next[i] = at[i] || (i > 0 && next[i - 1] && ref[i - 1] !== "/")
      else next[i] = i > 0 && at[i - 1] && ref[i - 1] === part
    }
    at = next
  }
  return at[ref.length]
}

const targets = (row, ref) => typeof ref === "string" && ref !== "" && ref.length <= 255 &&
  row.branches.some(glob => covers(glob, ref))

const namedInputs = trigger => Array.isArray(trigger.inputs) ? trigger.inputs : []

// An event is { on, payload }: `on` is the manifest row's `on`, and `payload`
// is the GitHub webhook body, { cron, scheduledTime } or { input, inputs }.
export function matchTrigger(trigger, event) {
  const row = rule(trigger)
  if (!row || !record(event) || event.on !== row.on || !record(event.payload)) return false
  const p = event.payload
  switch (row.on) {
    case "github.pull_request":
      return typeof p.action === "string" && row.actions.includes(p.action) &&
        record(p.pull_request) && record(p.pull_request.base) && targets(row, p.pull_request.base.ref)
    case "github.push":
      return typeof p.ref === "string" && p.ref.startsWith("refs/heads/") && p.deleted === false &&
        targets(row, p.ref.slice("refs/heads/".length))
    case "cron": {
      if (p.cron !== row.cron || !Number.isSafeInteger(p.scheduledTime) || p.scheduledTime % 60000 !== 0) return false
      const [, minute, hour, days] = cronRule.exec(row.cron)
      const at = new Date(p.scheduledTime)
      return at.getUTCMinutes() === Number(minute) && at.getUTCHours() === Number(hour) && onDay(days, at.getUTCDay())
    }
    default: {
      // Same admission rule as a run: every named input, and some input at all.
      const defs = namedInputs(trigger)
      const input = p.input ?? ""
      return typeof input === "string" &&
        defs.every(def => record(p.inputs) && Object.hasOwn(p.inputs, def?.key) && filled(p.inputs[def.key])) &&
        (filled(input) || defs.length > 0)
    }
  }
}

export function exampleEvent(trigger) {
  const row = rule(trigger)
  if (!row) throw new TypeError("trigger")
  const sha = "1".repeat(40), base = "0".repeat(40)
  const repository = { id: 1, name: "example", full_name: "example/example", default_branch: "main" }
  const sender = { login: "example", id: 1 }
  const ref = row.branches?.[0].replace(/\*+/g, "example")
  switch (row.on) {
    case "github.pull_request": {
      const action = row.actions[0]
      return {
        on: row.on,
        payload: {
          action,
          number: 1,
          ...(action === "synchronize" && { before: base, after: sha }),
          pull_request: {
            number: 1,
            state: action === "closed" ? "closed" : "open",
            title: "Example pull request",
            draft: false,
            merged: false,
            head: { ref: "example-change", sha },
            base: { ref, sha: base }
          },
          repository,
          sender
        }
      }
    }
    case "github.push": {
      const commit = { id: sha, message: "Example commit", timestamp: "2026-01-05T09:00:00Z", added: [], removed: [], modified: ["README.md"] }
      return {
        on: row.on,
        payload: {
          ref: "refs/heads/" + ref, before: base, after: sha, created: false, deleted: false, forced: false,
          commits: [commit], head_commit: commit, repository, pusher: { name: "example" }, sender
        }
      }
    }
    case "cron": {
      const [, minute, hour, days] = cronRule.exec(row.cron)
      // 2026-01-04 is a Sunday, so the day offset is the UTC weekday.
      const day = days === "*" ? 0 : days === "1-5" ? 1 : Number(days)
      return { on: row.on, payload: { cron: row.cron, scheduledTime: Date.UTC(2026, 0, 4 + day, Number(hour), Number(minute)) } }
    }
    default: {
      const defs = namedInputs(trigger)
      const payload = { input: "Example request" }
      if (defs.length) payload.inputs = Object.fromEntries(defs.map(def => [def.key, "Example " + def.key]))
      return { on: row.on, payload }
    }
  }
}

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

// The validated draft, detached from the editor and frozen, plus its print.
// Any edit to the draft changes the print.
function snapshot(flow) {
  try {
    const draft = readDraft(JSON.stringify(flow))
    const trigger = exportSkill(draft).trigger
    return { print: JSON.stringify(draft), request: freeze({ flow: draft, trigger }) }
  } catch {}
}

function refuse(code, cause) {
  throw Object.assign(new Error(code, { cause }), { code })
}

// Phases: idle → publishing → active → disabling → idle. A service call that
// fails leaves its outcome unknown: publishing → unconfirmed, disabling →
// undisabled. Neither is retried here; only the caller's next call moves on.
export function createPublication() {
  let phase = "idle", passed, current

  return {
    test(flow, event) {
      const shot = snapshot(flow)
      passed = shot && matchTrigger(shot.request.flow.trigger, event) &&
        (shot.request.trigger.on === "manual" || matchTrigger(shot.request.trigger, event))
        ? shot.print
        : undefined
      return passed !== undefined
    },

    status(flow) {
      if (phase !== "idle" && phase !== "active") return "pending"
      const print = snapshot(flow)?.print
      if (phase === "active") return print === current.print ? "active" : "changed"
      return print !== undefined && print === passed ? "tested" : "untested"
    },

    async publish(flow, service) {
      if (typeof service?.publish !== "function") refuse("service")
      const shot = snapshot(flow)
      if (!shot) refuse("invalid")
      if (phase === "publishing" || phase === "disabling") refuse("busy")
      if (phase === "active") refuse(shot.print === current.print ? "duplicate" : "changed")
      if (phase === "undisabled" || (phase === "unconfirmed" && shot.print !== current.print)) refuse("unconfirmed")
      if (shot.print !== passed) refuse("untested")
      passed = undefined
      // A retry after an unknown outcome resends the identical frozen request.
      if (phase === "idle") current = shot
      phase = "publishing"
      let id
      try {
        id = await service.publish(current.request)
      } catch (cause) {
        phase = "unconfirmed"
        refuse("unknown", cause)
      }
      if (typeof id !== "string" || id === "") {
        phase = "unconfirmed"
        refuse("unknown")
      }
      current.id = id
      phase = "active"
      return id
    },

    async disable(service) {
      if (typeof service?.disable !== "function") refuse("service")
      if (phase === "publishing" || phase === "disabling") refuse("busy")
      if (phase === "unconfirmed") refuse("unconfirmed")
      if (phase === "idle") refuse("inactive")
      phase = "disabling"
      try {
        await service.disable(current.id)
      } catch (cause) {
        phase = "undisabled"
        refuse("unknown", cause)
      }
      current = undefined
      phase = "idle"
    }
  }
}
