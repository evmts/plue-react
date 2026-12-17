import { describe, expect, it } from "vitest"
import {
  broken,
  interrupted,
  nothingTold,
  reasonOf,
  replayClock,
  stageOf,
  stoppedCode,
  type Told,
  unanswered
} from "../../src/cli/Stage.vibe"
import { exitCodes } from "../../src/contract/Command.vibe"

describe("the stage a progress line of a replay begins", () => {
  it("is the way and the commit of each run a replay announces", () => {
    expect(stageOf("2/5 3f2a1c9 baseline")).toEqual({ doing: "running the baseline", commit: "3f2a1c9" })
    expect(stageOf("2/5 3f2a1c9 normal")).toEqual({ doing: "running normal mode", commit: "3f2a1c9" })
    expect(stageOf("12/20 3f2a1c9 fast")).toEqual({ doing: "running fast mode", commit: "3f2a1c9" })
    expect(stageOf("5/5 adbc881 with files generated for replay")).toEqual({
      doing: "running normal mode with files generated for replay",
      commit: "adbc881"
    })
    expect(stageOf("first run 746ef07 baseline")).toEqual({
      doing: "running the first run of the baseline",
      commit: "746ef07"
    })
    expect(stageOf("first run 746ef07 fast")).toEqual({
      doing: "running the first run of fast mode",
      commit: "746ef07"
    })
  })

  it("is the check of what passes on this machine, for jobs and for a repository's own targets", () => {
    expect(stageOf("checking which jobs pass on this machine at 746ef07")).toEqual({
      doing: "checking which jobs pass on this machine",
      commit: "746ef07"
    })
    expect(stageOf("checking which targets pass on this machine at 746ef07")).toEqual({
      doing: "checking which targets pass on this machine",
      commit: "746ef07"
    })
  })

  it("is nothing for a line that begins no run", () => {
    for (
      const line of [
        "2/5 3f2a1c9 not replayed",
        "2/5 3f2a1c9 fast not measured",
        "fails here: ci.yml:build: exit 1 (at 746ef07 and adbc881)",
        "steps run without a file-system jail: bubblewrap is not installed",
        "2/5 3f2a1c9 normal ran again: //:a",
        ""
      ]
    ) expect(stageOf(line), line).toBeUndefined()
  })
})

const at: Told = {
  stage: { doing: "running normal mode", commit: "adbc881" },
  directories: ["/tmp/smithers-ci-replay-x"]
}
const preparing: Told = { stage: undefined, directories: ["/tmp/smithers-ci-replay-x"] }

describe("the line of a program that stopped without an exit code of its own", () => {
  it("says the replay stopped without an answer, and at which stage and commit", () => {
    expect(unanswered(at)).toBe("smithers-ci: replay: stopped without an answer while running normal mode at adbc881")
    expect(unanswered(preparing)).toBe("smithers-ci: replay: stopped without an answer while preparing the replay")
  })

  it("closes timed updates with the stage and revision that were interrupted", () => {
    expect(interrupted(at)).toBe("smithers-ci: replay: interrupted while running normal mode at adbc881")
    expect(interrupted(preparing)).toBe("smithers-ci: replay: interrupted while preparing the replay")
    expect(interrupted(nothingTold)).toBe("smithers-ci: interrupted")
  })

  it("names no replay when none had begun", () => {
    expect(unanswered(nothingTold)).toBe("smithers-ci: stopped without an answer")
    expect(broken(nothingTold, new Error("no such file"))).toBe(
      "smithers-ci: stopped on an error of its own: no such file"
    )
  })

  it("gives an error's message after the stage", () => {
    expect(broken(at, new Error("EACCES: permission denied, rmdir '/tmp/x'"))).toBe(
      "smithers-ci: replay: stopped on an error of its own while running normal mode at adbc881: "
        + "EACCES: permission denied, rmdir '/tmp/x'"
    )
    expect(broken(preparing, "a plain value")).toBe(
      "smithers-ci: replay: stopped on an error of its own while preparing the replay: a plain value"
    )
  })

  it("exits with the code the command reference lists for a command that could not finish", () => {
    expect(stoppedCode).toBe(exitCodes.failed)
    expect(stoppedCode).toBe(4)
  })
})

describe("the reason a line gives", () => {
  it("is one line", () => {
    expect(reasonOf(new Error("first line\n    at second (file.js:1:1)\n"))).toBe("first line at second (file.js:1:1)")
  })

  it("holds no URL's user name or password", () => {
    expect(reasonOf(new Error("fetch https://someone:hunter2@example.invalid/x failed"))).toBe(
      "fetch https://example.invalid/x failed"
    )
    expect(reasonOf("clone of 'https://token@example.invalid/r.git' refused")).toBe(
      "clone of 'https://example.invalid/r.git' refused"
    )
  })

  it("is cut at 300 characters", () => {
    const reason = reasonOf(new Error("x".repeat(400)))
    expect(reason).toBe(`${"x".repeat(300)}…`)
    expect(reasonOf(new Error("y".repeat(300)))).toBe("y".repeat(300))
  })

  it("is a fixed phrase for a value that cannot say what it is", () => {
    const mute = {
      toString: () => {
        throw new Error("no words")
      }
    }
    expect(reasonOf(mute)).toBe("an error with no message")
    expect(reasonOf(undefined)).toBe("undefined")
  })
})

describe("replay updates", () => {
  it("estimates the remaining time from completed intervals, excluding warmup", () => {
    const clock = replayClock(0)
    expect(clock.line(10000)).toContain("10s elapsed · preparing replay · time remaining unknown")
    clock.observe("first run adbc881 baseline", 12000)
    clock.observe("1/3 adbc881 baseline", 40000)
    clock.observe("1/3 adbc881 normal", 51000)
    expect(clock.line(55000)).toContain("1/3 adbc881 normal · time remaining unknown")
    clock.observe("2/3 3f2a1c9 baseline", 60000)
    expect(clock.line(70000)).toContain("about 30s left at this pace")
    expect(clock.line(101000)).toContain("time remaining unknown")
  })

  it("drops the estimate when replay starts the extra check", () => {
    const clock = replayClock(0)
    clock.observe("1/3 adbc881 baseline", 40000)
    clock.observe("2/3 3f2a1c9 baseline", 60000)
    expect(clock.line(70000)).toContain("about 30s left at this pace")
    clock.observe("3/3 e71d451 with files generated for replay", 75000)
    expect(clock.line(80000)).toContain("3/3 e71d451 with files generated for replay · time remaining unknown")
  })

  it("includes current baseline work in the existing timed update, clearing it after the pass", () => {
    const clock = replayClock(0)
    clock.observe("first run adbc881 baseline", 500)
    clock.activity.begin(6)
    clock.activity.at(2, 1, 1000)
    clock.observe("fails here: private", 2000)
    const line = clock.line(480000)
    expect(line).toBe(
      "smithers-ci: 480s elapsed · first run adbc881 baseline · 0/6 jobs finished · 1 active · job 2 step 1 for 479s · time remaining unknown · next update in 10s"
    )
    clock.activity.end()
    clock.observe("first run adbc881 normal", 481000)
    expect(clock.line(490000)).toContain("first run adbc881 normal · time remaining unknown")
  })

  it("drops projections on skipped or repeated stages, never repeating arbitrary output", () => {
    const clock = replayClock(0)
    clock.observe("1/3 adbc881 baseline", 10)
    clock.observe("2/3 3f2a1c9 baseline", 20)
    clock.observe("2/3 3f2a1c9 again without private", 25)
    expect(clock.line(26)).toContain("updating replay plan · time remaining unknown")
    expect(clock.line(26)).not.toContain("private")
    clock.observe("3/3 adbc881 baseline", 30)
    expect(clock.line(33)).toContain("time remaining unknown")
    clock.observe("1/3 adbc881 baseline", 40)
    clock.observe("3/3 3f2a1c9 baseline", 50)
    expect(clock.line(51)).toContain("time remaining unknown")
    clock.observe("3/3 3f2a1c9 not replayed", 52)
    expect(clock.line(55)).toContain("updating replay plan")
  })
})
