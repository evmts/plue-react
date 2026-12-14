import { expect, it } from "vitest"

// Bound the reservation/worker protocol to four generations. A reservation
// can race every pending worker, including one whose controller died during
// handoff. Assume unreliable liveness hints (even a live owner may appear
// dead) and atomic SQLite acquisition/release. Each attempt can start once.
// "gone" covers a dropped launch or a worker crash, both release the lease.
type Phase = "waiting" | "running" | "gone"

const explore = (lease: boolean, fence: boolean) => {
  const seen = new Set<string>()
  const violations = new Set<string>()
  const visit = (attempts: ReadonlyArray<Phase>): void => {
    const key = attempts.join("/")
    if (seen.has(key)) return
    seen.add(key)
    const active = attempts.filter((phase) => phase === "running").length
    if (active > 1) violations.add("overlap")
    if (active && attempts.at(-1) !== "running") violations.add("superseded owner")
    const available = !lease || active === 0
    if (available && attempts.length < 4) visit([...attempts, "waiting"])
    for (const [index, phase] of attempts.entries()) {
      if (phase === "gone") continue
      const next = [...attempts]
      next[index] = "gone"
      visit(next)
      if (phase === "waiting" && available && (!fence || index === attempts.length - 1)) {
        next[index] = "running"
        visit(next)
      }
    }
  }
  visit([])
  return { seen, violations }
}

it("bounds retry interleavings and detects the failure of either ownership guard", () => {
  const checked = explore(true, true)
  expect(checked.seen.size).toBe(46)
  expect(checked.seen.has("gone/gone/gone/running")).toBe(true)
  expect(checked.violations.size).toBe(0)
  expect(explore(false, true).violations.has("overlap")).toBe(true)
  expect(explore(true, false).violations.has("superseded owner")).toBe(true)
})
