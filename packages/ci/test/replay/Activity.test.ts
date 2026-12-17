import { describe, expect, it } from "vitest"
import { baselineActivity } from "../../src/replay/Activity.ts"

describe("baseline activity", () => {
  it("shows the oldest active operation, with blocked jobs separate from jobs that finished", () => {
    const activity = baselineActivity()
    expect(activity.line(0)).toBe("")
    activity.begin(4)
    expect(activity.line(500)).toBe("0/4 jobs finished · 0 active")
    activity.at(3, "setup", 1000)
    activity.at(1, "setup", 2000)
    expect(activity.line(10500)).toBe("0/4 jobs finished · 2 active · job 3 setup for 9s")
    activity.at(3, 1, 11000)
    expect(activity.line(12000)).toContain("job 1 setup for 10s")
    activity.at(1, 2, 13000)
    expect(activity.line(14000)).toContain("job 3 step 1 for 3s")
    activity.settle(3)
    activity.settle(4)
    expect(activity.line(15000)).toBe("1/4 jobs finished · 1 blocked · 1 active · job 1 step 2 for 2s")
    activity.at(1, "cleanup", 16000)
    expect(activity.line(15000)).toContain("job 1 cleanup for 0s")
    activity.end()
    expect(activity.line(18000)).toBe("")
    activity.begin(1)
    expect(activity.line(19000)).toBe("0/1 jobs finished · 0 active")
  })
})
