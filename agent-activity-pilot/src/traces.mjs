/**
 * Three synthetic five-minute agent traces. Nothing here comes from a real run.
 *
 * Each trace has a fixed script of outcomes (starts, finishes, failures, approval
 * requests) and seeded progress chatter between them. Each comes in two forms, A and B,
 * with the same shape and different names, so one person can hear both policies without
 * hearing the same story twice.
 */
export const TRACE_MS = 300_000
export const TRACE_NAMES = Object.freeze(["quiet", "mixed", "busy"])
export const FORMS = Object.freeze(["A", "B"])
export const CRITICAL = Object.freeze(["failed", "needs_you"])

export const isCritical = (event) => CRITICAL.includes(event.kind)

/** mulberry32: a small seeded generator, so every build replays the same bytes. */
const seeded = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

const NAMES = {
  A: ["Lint", "Docs", "Unit tests", "Search index", "Billing page", "Login page", "Translations", "Release notes"],
  B: ["Formatter", "Tutorial", "Browser tests", "Image cache", "Profile page", "Signup page", "Email copy", "Changelog"],
}
const ASKS = {
  A: ["delete the old cache", "publish version 2.4", "add a paid font", "merge the menu change", "email the beta list"],
  B: ["drop the unused table", "publish version 5.1", "install a chart library", "merge the footer change", "restart the preview"],
}
const FAILS = {
  A: ["out of disk space", "3 type errors", "network timed out", "2 checks failed", "missing translation file"],
  B: ["out of memory", "5 broken links", "server refused the request", "4 checks failed", "missing image file"],
}

/**
 * [seconds, agent index, kind, text index or literal]. `failed` texts index FAILS and
 * `needs_you` texts index ASKS. `resolved` is a teammate's answer; it ends a wait.
 */
const SCRIPTS = {
  quiet: {
    agents: 2,
    everyMs: [14_000, 26_000],
    beats: [
      [2, 0, "started"], [6, 1, "started"],
      [82, 0, "failed", 1], [96, 0, "started"],
      [150, 1, "needs_you", 0],
      [231, 0, "done"],
    ],
  },
  mixed: {
    agents: 4,
    everyMs: [7_000, 15_000],
    beats: [
      [1, 0, "started"], [3, 1, "started"], [5, 2, "started"], [40, 3, "started"],
      [61, 2, "failed", 3], [70, 2, "started"],
      [95, 1, "needs_you", 1], [128, 1, "resolved"],
      [140, 0, "done"],
      [171, 3, "needs_you", 3], [172.5, 2, "failed", 2],
      [215, 1, "done"], [236, 2, "started"],
    ],
  },
  busy: {
    agents: 8,
    everyMs: [3_000, 8_000],
    beats: [
      [1, 0, "started"], [1.2, 1, "started"], [1.4, 2, "started"], [2, 3, "started"],
      [2.2, 4, "started"], [3, 5, "started"], [20, 6, "started"], [21, 7, "started"],
      [48, 3, "failed", 0], [60, 3, "started"],
      // The same task fails the same way again: a repeat must be told again.
      [66, 3, "failed", 0], [80, 3, "started"],
      [92, 4, "needs_you", 2], [104, 4, "resolved"],
      [118, 1, "done"],
      // Four at once: more than the toast stack's three places.
      [150, 2, "failed", 3], [150.1, 5, "needs_you", 1], [150.2, 6, "failed", 4], [150.3, 7, "needs_you", 4],
      // One more while the four are still being read out.
      [151.6, 0, "failed", 1],
      [176, 7, "resolved"], [181, 6, "started"], [184, 0, "started"], [190, 2, "started"],
      [222, 0, "done"], [240, 7, "done"], [252, 2, "done"], [275, 6, "done"],
    ],
  },
}

const PROGRESS = [
  (n) => `read ${n} of 60 files`,
  (n) => `step ${1 + (n % 9)} of 9`,
  (n) => `checked ${n * 7} lines`,
  (n) => `${n} of 60 items ready`,
]

/** One trace as an ordered list of `{ id, t, agent, kind, text }`; `t` is milliseconds from the start. */
export function makeTrace(name, form = "A") {
  const script = SCRIPTS[name]
  if (script === undefined || !FORMS.includes(form)) throw new Error(`Unknown trace ${name}/${form}`)
  const random = seeded(TRACE_NAMES.indexOf(name) * 100 + FORMS.indexOf(form) + 7)
  const agents = NAMES[form].slice(0, script.agents)
  const events = script.beats.map(([seconds, at, kind, text]) => ({
    t: Math.round(seconds * 1000),
    agent: agents[at],
    kind,
    text: kind === "failed" ? FAILS[form][text] : kind === "needs_you" ? ASKS[form][text] : "",
  }))
  // Progress only while an agent works: from a start or an answer to the next beat that stops it.
  agents.forEach((agent, at) => {
    const own = events.filter((event) => event.agent === agent).sort((a, b) => a.t - b.t)
    own.forEach((beat, index) => {
      if (beat.kind !== "started" && beat.kind !== "resolved") return
      const end = own[index + 1]?.t ?? TRACE_MS
      const [low, high] = script.everyMs
      let count = 1
      for (let t = beat.t + low + random() * (high - low); t < end - 500; t += low + random() * (high - low)) {
        events.push({ t: Math.round(t), agent, kind: "progress", text: PROGRESS[at % PROGRESS.length](count++) })
      }
    })
  })
  return events
    .sort((a, b) => a.t - b.t || a.agent.localeCompare(b.agent))
    .map((event, index) => ({ id: `${name}-${form}-${index}`, ...event }))
}
