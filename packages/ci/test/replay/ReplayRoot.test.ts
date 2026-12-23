import { describe, expect, it } from "vitest"
import { isPlannerLease, macReplayRoot, scratchAdvice } from "../../src/replay/ReplayRoot.ts"

describe("the macOS replay directory", () => {
  const standard = { directory: "/private/tmp", prefix: "smithers-ci-replay-" }
  const resolve = (value: string) => value
  const volume = "/Volumes/My disk"
  const custom = { directory: volume, prefix: "sci-" }

  it("uses the real location of a short temporary folder on a mounted volume", () => {
    expect(macReplayRoot("darwin", "/tmp/alias", () => volume)).toEqual(custom)
    expect(macReplayRoot("darwin", volume, resolve)).toEqual(custom)
    expect(macReplayRoot("darwin", "/tmp")).toEqual(standard)
    expect(macReplayRoot("linux", volume, resolve)).toEqual(standard)
    expect(macReplayRoot("darwin", "relative", resolve)).toEqual(standard)
    expect(macReplayRoot("darwin", "/tmp", () => {
      throw new Error("unavailable")
    })).toEqual(standard)
  })

  it("explains the mounted folder limit only where the short socket path is required", () => {
    expect(scratchAdvice("darwin")).toBe(
      ". On macOS use a writable folder under /Volumes/ whose resolved path is at most 27 bytes"
    )
    expect(scratchAdvice("linux")).toBe("")
    expect(scratchAdvice("win32")).toBe("")
  })

  it("counts the resolved path in bytes, keeping the same room for socket names", () => {
    const longest = "/Volumes/" + "é".repeat(9)
    expect(macReplayRoot("darwin", longest, resolve)).toEqual({ directory: longest, prefix: "sci-" })
    expect(macReplayRoot("darwin", "/Volumes/T", () => longest + "x")).toEqual(standard)
    expect(macReplayRoot("darwin", "/private/var/folders/macos/T", resolve)).toEqual(standard)
  })

  it("recognizes only the chosen directory, exact random suffix and planner subdirectory", () => {
    const leases = "/sci-1bC4de/planner-machines"
    expect(isPlannerLease(volume + leases, custom)).toBe(true)
    expect(isPlannerLease("/private/tmp/smithers-ci-replay-Ab3de6/planner-machines", standard)).toBe(true)
    for (
      const candidate of [
        "/Volumes/Other" + leases,
        volume + "2" + leases,
        volume + leases + "/child",
        volume + leases + "\n",
        volume + "/sci-abc/../planner-machines",
        volume + "/sci-abc1234/planner-machines",
        volume + "/sci-abc123/machines",
        "/private/tmp/smithers-ci-replay-Ab3de6/planner-machines"
      ]
    ) expect(isPlannerLease(candidate, custom)).toBe(false)
  })
})
