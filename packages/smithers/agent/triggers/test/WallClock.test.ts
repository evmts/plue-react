import { Cron, Result } from "effect"
import { expect, it } from "vitest"
import * as WallClock from "../src/internal/WallClock.ts"

it.each(["2026-03-08T10:00:00Z", "2026-11-01T09:00:00Z"])(
  "bounds offset work for dense schedules around %s",
  (transition) => {
    const wall = WallClock.compile(Result.getOrThrow(Cron.parse("* * * * * *", "America/Los_Angeles")))
    let calls = 0
    const counted = {
      ...wall,
      offset: (time: number) => {
        calls++
        return wall.offset(time)
      }
    }
    for (const delta of [-1_000, 0, 6 * 3_600_000]) {
      const start = Date.parse(transition) + delta
      expect(WallClock.next(counted, start)).toBe(start + 1_000)
      expect(WallClock.previousAtOrBefore(counted, start + 500)).toBe(start)
    }
    expect(calls).toBeLessThan(100)
  }
)
