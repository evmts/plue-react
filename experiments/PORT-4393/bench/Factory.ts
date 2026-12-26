/**
 * The people this is for run a software factory. These are the seven moments
 * they want an agent to start at, and a generated history to try them on: some
 * repositories, some days, with the timing, gaps, repeats and late deliveries
 * webhooks really have. All of it is made up and comes from one seed.
 */
import type { Row } from "../src/Engine.ts"
import * as Situation from "../src/Situation.ts"
import { random } from "../test/Random.ts"

const { hours, minutes, seconds } = Situation

export const day = hours(24)
/** A Monday in winter. */
export const start = Date.parse("2026-01-05T00:00:00.000Z")

export const factory = (lateness = seconds(30), repos = 1): ReadonlyArray<Situation.Situation> => [
  Situation.make({
    id: "ci-broken",
    flowId: "ci/diagnose",
    by: ["repo", "branch"],
    lateness,
    when: Situation.count("ci.failed", 3, minutes(30))
  }),
  Situation.make({
    id: "review-when-settled",
    flowId: "review/change",
    by: ["repo", "pr"],
    lateness,
    when: Situation.quiet(["pr.opened", "pr.pushed"], minutes(20), ["pr.merged", "pr.closed"])
  }),
  Situation.make({
    id: "review-overdue",
    flowId: "review/nudge",
    by: ["repo", "pr"],
    lateness,
    when: Situation.absent("pr.opened", ["pr.reviewed", "pr.merged", "pr.closed"], hours(4))
  }),
  Situation.make({
    id: "ready-to-merge",
    flowId: "merge/propose",
    by: ["repo", "pr"],
    lateness,
    when: Situation.all(
      [Situation.event("ci.passed"), Situation.event("pr.reviewed", { verdict: "approved" })],
      hours(24),
      ["pr.pushed", "pr.merged", "pr.closed"]
    )
  }),
  Situation.make({
    id: "deploy-stuck",
    flowId: "ops/rollback-plan",
    by: ["repo", "deploy"],
    lateness,
    when: Situation.absent("deploy.started", ["deploy.healthy", "deploy.failed"], minutes(10))
  }),
  Situation.make({
    id: "bad-release",
    flowId: "ops/triage-release",
    by: "repo",
    lateness,
    when: Situation.sequence(["release.published", "errors.spiked"], minutes(30), "release.rolled-back")
  }),
  ...Array.from({ length: repos }, (_, repo) =>
    Situation.make({
      id: `backup-missing-${repo}`,
      flowId: "ops/check-backup",
      lateness,
      when: Situation.overdue(Situation.event("backup.done", { repo }), "0 3 * * *", "America/New_York", minutes(45))
    }))
]

export interface Traffic {
  readonly seed: number
  readonly days: number
  readonly repos: number
  /** Pull requests opened in a repository on a working day. */
  readonly pullRequests: number
  /** Share of events delivered twice. */
  readonly repeated: number
  /** How long a delivery takes. */
  readonly delay: (r: ReturnType<typeof random>) => number
}

/** Most webhooks arrive within a second; one in fifty takes half a minute, one in three hundred ten. */
export const usualDelay: Traffic["delay"] = (r) => {
  const chance = r.next()
  if (chance < 0.003) return Math.floor(r.next() * minutes(10))
  if (chance < 0.023) return Math.floor(r.next() * seconds(30))
  return 40 + Math.floor(-Math.log(1 - r.next()) * 250)
}

/** A bad day for the sender: one delivery in ten takes up to a quarter of an hour. */
export const roughDelay: Traffic["delay"] = (r) =>
  r.next() < 0.1 ? Math.floor(r.next() * minutes(15)) : usualDelay(r)

export const usual: Traffic = { seed: 7, days: 30, repos: 4, pullRequests: 12, repeated: 0.03, delay: usualDelay }

/** What happened, and the deliveries of it in arrival order, repeats included. */
export const generate = (traffic: Traffic): {
  readonly happened: Array<Situation.Event>
  readonly deliveries: Array<Row & { readonly kind: "event" }>
} => {
  const r = random(traffic.seed)
  const happened: Array<Situation.Event> = []
  const add = (type: string, at: number, data: Situation.Event["data"]): void => {
    happened.push({ id: `evt-${happened.length}`, type, at: Math.floor(at), data })
  }
  const wait = (mean: number): number => -Math.log(1 - r.next()) * mean
  let pr = 0
  let deploy = 0
  for (let repo = 0; repo < traffic.repos; repo++) {
    for (let date = 0; date < traffic.days; date++) {
      const midnight = start + date * day
      const weekend = date % 7 >= 5
      if (r.next() > 0.06) add("backup.done", midnight + hours(8) + minutes(2) + wait(minutes(9)), { repo })
      const opened = Math.round(traffic.pullRequests * (weekend ? 0.15 : 1) * (0.6 + 0.8 * r.next()))
      for (let index = 0; index < opened; index++) {
        const id = ++pr
        const branch = `b${id}`
        let at = midnight + hours(13) + r.next() * hours(9)
        add("pr.opened", at, { repo, pr: id, branch })
        const pushes = r.below(6)
        for (let push = 0; push <= pushes; push++) {
          if (push > 0) {
            at += wait(minutes(12))
            add("pr.pushed", at, { repo, pr: id, branch })
          }
          const passed = push === pushes ? r.next() < 0.9 : r.next() < 0.45
          add(passed ? "ci.passed" : "ci.failed", at + minutes(3) + wait(minutes(2)), { repo, pr: id, branch })
        }
        if (r.next() < 0.85) {
          const reviewed = at + minutes(5) + wait(hours(2.2))
          add("pr.reviewed", reviewed, { repo, pr: id, verdict: r.next() < 0.75 ? "approved" : "changes" })
          if (r.next() < 0.7) {
            const merged = reviewed + wait(minutes(40))
            add("pr.merged", merged, { repo, pr: id, branch })
            const started = merged + minutes(1)
            add("deploy.started", started, { repo, deploy: ++deploy })
            const fate = r.next()
            if (fate < 0.93) {
              const settled = started + minutes(2) + wait(minutes(2))
              add(fate < 0.9 ? "deploy.healthy" : "deploy.failed", settled, { repo, deploy })
            }
          }
        }
      }
      if (!weekend && r.next() < 0.5) {
        const released = midnight + hours(18) + r.next() * hours(3)
        add("release.published", released, { repo })
        if (r.next() < 0.3) {
          const spiked = released + minutes(1) + wait(minutes(12))
          if (r.next() < 0.25) add("release.rolled-back", released + (spiked - released) * r.next(), { repo })
          for (let more = 0; more <= r.below(4); more++) add("errors.spiked", spiked + more * minutes(3), { repo })
        }
      }
    }
  }
  const deliveries = happened.flatMap((event) => {
    const first = { kind: "event" as const, now: event.at + traffic.delay(r), event }
    return r.next() < traffic.repeated ? [first, { ...first, now: first.now + Math.floor(wait(seconds(20))) }] : [first]
  }).sort((a, b) => a.now - b.now)
  return { happened, deliveries }
}

/** The first delivery of each event: what a log that refuses repeats holds. */
export const once = <A extends { readonly event: Situation.Event }>(deliveries: ReadonlyArray<A>): Array<A> => {
  const seen = new Set<string>()
  return deliveries.filter(({ event }) => !seen.has(event.id) && seen.add(event.id))
}
