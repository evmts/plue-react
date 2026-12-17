import * as Arbitrary from "effect/Arbitrary"
import * as Schema from "effect/Schema"
import { expect, it } from "vitest"
import { replayClock } from "../../src/cli/Stage.vibe"
import { check } from "../replay/fuzz.ts"

const integer = (minimum: number, maximum: number) =>
  Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))

const jobs = Arbitrary.array(
  Arbitrary.all({
    blocked: Arbitrary.schema(Schema.Boolean),
    delay: integer(0, 5),
    period: integer(1, 4),
    steps: integer(1, 4)
  }),
  { minLength: 2, maxLength: 8 }
)

it("reports the oldest unfinished step across interleaved jobs and forgets prior passes on retry", () =>
  check(jobs, 121708, (jobs) => {
    const clock = replayClock(0)
    const { activity } = clock
    clock.observe("1/2 aaaa111 baseline", 0)
    activity.begin(3)
    activity.at(3, "cleanup", 0)
    activity.settle(1)
    activity.at(2, 1, 1)
    activity.settle(2)
    activity.begin(jobs.length)
    // Generate each timeline independently. The job offset makes simultaneous
    // callbacks deterministic without relying on map insertion order.
    const timelines = jobs.map(({ blocked, delay, period, steps }, i) => {
      const phases = blocked
        ? []
        : ["setup" as const, ...Array.from({ length: steps }, (_, j) => j + 1), "cleanup" as const]
      return [...phases, "done" as const].map((phase, j) => ({
        phase,
        job: i + 1,
        at: (delay + period * j) * 1000 + i + 1
      }))
    })
    for (const { job, phase, at } of timelines.flat().sort((a, b) => a.at - b.at)) {
      if (phase === "done") activity.settle(job)
      else activity.at(job, phase, at)
      const latest = timelines.flatMap((timeline) => timeline.filter((event) => event.at <= at).slice(-1))
      const active = latest.filter((event) => event.phase !== "done").sort((a, b) => a.at - b.at)
      const blocked = latest.filter((event) => jobs[event.job - 1]!.blocked).length
      const finished = latest.length - active.length - blocked
      const oldest = active[0]
      const detail = [
        finished + "/" + jobs.length + " jobs finished",
        ...(blocked ? [blocked + " blocked"] : []),
        active.length + " active"
      ]
      if (oldest) {
        const step = typeof oldest.phase === "number" ? "step " + oldest.phase : oldest.phase
        detail.push("job " + oldest.job + " " + step + " for " + Math.floor((at - oldest.at) / 1000) + "s")
      }
      expect(clock.line(at)).toContain("baseline · " + detail.join(" · ") + " · time remaining unknown")
    }
    activity.end()
    expect(clock.line(60_000)).toContain("baseline · time remaining unknown")
  }))

it("estimates from completed intervals only and invalidates estimates on retries, skips and overruns", () =>
  check(
    Arbitrary.all({
      warmup: integer(0, 1_000_000),
      intervals: Arbitrary.array(integer(1, 100_000), { minLength: 1, maxLength: 8 }),
      remaining: integer(2, 10),
      interruption: Arbitrary.schema(Schema.Literals(["not replayed", "again without private-job"]))
    }),
    121709,
    ({ warmup, intervals, remaining, interruption }) => {
      const clock = replayClock(0)
      const total = intervals.length + remaining
      const marker = (n: number) => n + "/" + total + " abc1234 "
      clock.observe("first run abc1234 baseline", 0)
      clock.observe(marker(1) + "baseline", warmup)
      expect(clock.line(warmup)).toContain("time remaining unknown")
      let now = warmup
      for (const [i, duration] of intervals.entries()) {
        clock.observe(marker(i + 1) + "normal", now + Math.floor(duration / 2))
        now += duration
        clock.observe(marker(i + 2) + "baseline", now)
        const completed = i + 1
        const remainingMs = (now - warmup) * (total - completed) / completed
        expect(clock.line(now)).toContain("about " + Math.ceil(remainingMs / 1000) + "s left at this pace")
        expect(clock.line(now + Math.ceil(remainingMs))).toContain("time remaining unknown")
      }
      clock.observe(marker(intervals.length + 1) + interruption, now)
      expect(clock.line(now)).toContain("updating replay plan · time remaining unknown")
      clock.observe(marker(intervals.length + 2) + "baseline", now + 1)
      expect(clock.line(now + 1)).toContain("baseline · time remaining unknown")
    }
  ))
