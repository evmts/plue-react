import { describe, expect, it } from "vitest"
import { analyzeSchedule, isConfined } from "../src/generate/Schedule.ts"
import type { Leg, StepPlan, StepTarget } from "../src/generate/Steps.vibe"

const target = (label: string, extra: Partial<StepTarget> = {}): StepTarget => ({
  label,
  rule: "check",
  script: `bash -e -c 'echo ${label}'`,
  env: {},
  inheritEnv: [],
  runEnv: [],
  host: "linux",
  dependencies: [],
  title: `${label} / ${label}:1`,
  job: label,
  step: `${label}:1`,
  part: undefined,
  variant: {},
  inputs: undefined,
  outputs: undefined,
  also: [],
  keeps: false,
  atOnce: false,
  shares: [],
  machine: label,
  ...extra
})

const confinedCheck = (label: string, extra: Partial<StepTarget> = {}): StepTarget =>
  target(label, {
    inputs: [`packages/${label}/**`],
    machine: undefined,
    ...extra
  })

const planOf = (targets: ReadonlyArray<StepTarget>, legs: ReadonlyArray<Leg> = []): StepPlan => ({
  targets,
  notes: [],
  runners: ["ubuntu-latest"],
  triggers: ["push"],
  toolchains: [],
  legs
})

const legOf = (id: string, labels: ReadonlyArray<string>, runner = "ubuntu-latest"): Leg => ({
  id,
  runner,
  name: `leg-${id}`,
  toolchains: [],
  labels
})

describe("isConfined", () => {
  it("is true only for narrowed check targets with declared inputs that do not keep cache files", () => {
    const check = confinedCheck("c1")
    expect(isConfined(check, true)).toBe(true)
    expect(isConfined(check, false)).toBe(false)
    expect(isConfined(target("w1"), true)).toBe(false)
    expect(isConfined(confinedCheck("setup", { rule: "setup" }), true)).toBe(false)
    expect(isConfined(confinedCheck("keeps", { keeps: true }), true)).toBe(false)
  })
})

describe("analyzeSchedule", () => {
  it("handles an empty plan as parallel with empty analysis structures", () => {
    const schedule = analyzeSchedule(planOf([]), true)
    expect(schedule.mode).toBe("parallel")
    expect(schedule.exclusiveLabels.size).toBe(0)
    expect(schedule.parallelLabels).toEqual([])
    expect(schedule.parallelPairs).toBe(0)
    expect(schedule.conflicts).toEqual([])
    expect(schedule.groups).toEqual([])
    expect(schedule.isolation.size).toBe(0)
    expect(schedule.criticalPath.size).toBe(0)
    expect(schedule.rankedLabels).toEqual([])
    expect(schedule.workflowSerial).toBe(false)
    expect(schedule.maxJobs).toBeUndefined()
  })

  it("runs isolated-checkout targets on distinct machines in parallel without forcing --jobs 1", () => {
    const isolatedA = target("job-a", { machine: "job-a" })
    const isolatedB = target("job-b", { machine: "job-b" })
    const checks = [confinedCheck("check-1"), confinedCheck("check-2")]
    const schedule = analyzeSchedule(planOf([isolatedA, isolatedB, ...checks]), true)

    expect(schedule.mode).toBe("parallel")
    expect(schedule.conflicts).toEqual([])
    expect(schedule.exclusiveLabels.size).toBe(0)
    expect(schedule.parallelLabels).toEqual(["job-a", "job-b", "check-1", "check-2"])
    expect(schedule.parallelPairs).toBe(6)
    expect(schedule.workflowSerial).toBe(false)
    expect(schedule.maxJobs).toBeUndefined()

    // Unordered non-atOnce targets on the SAME machine still conflict as `shared-tree`.
    const sameMachine = analyzeSchedule(
      planOf([target("m-1", { machine: "shared-job" }), target("m-2", { machine: "shared-job" })]),
      true
    )
    expect(sameMachine.mode).toBe("serial")
    expect(sameMachine.conflicts).toEqual([{ left: "m-1", right: "m-2", reason: "shared-tree" }])
    expect(sameMachine.workflowSerial).toBe(true)
    expect(sameMachine.maxJobs).toBe(1)
  })

  it("schedules 2 conflicting shared-tree writers exclusively while running 8 independent checks in parallel", () => {
    const writers = [target("writer-a", { machine: undefined }), target("writer-b", { machine: undefined })]
    const checks = Array.from({ length: 8 }, (_, index) => confinedCheck(`check-${index + 1}`))
    const schedule = analyzeSchedule(planOf([...writers, ...checks]), true)

    expect(schedule.mode).toBe("exclusive-writers")
    expect([...schedule.exclusiveLabels]).toEqual(["writer-a", "writer-b"])
    expect(schedule.parallelLabels).toEqual(checks.map((entry) => entry.label))
    expect(schedule.parallelPairs).toBe(28)
    expect(schedule.workflowSerial).toBe(false)
    expect(schedule.maxJobs).toBeUndefined()

    // Soundness invariant: every conflict edge has at least one endpoint in `exclusiveLabels`.
    expect(schedule.conflicts).toHaveLength(17)
    for (const edge of schedule.conflicts) {
      expect(schedule.exclusiveLabels.has(edge.left) || schedule.exclusiveLabels.has(edge.right)).toBe(true)
    }
    expect(schedule.conflicts.find((edge) => edge.left === "writer-a" && edge.right === "writer-b")?.reason).toBe(
      "shared-tree"
    )
    expect(schedule.conflicts.filter((edge) => edge.reason === "writer-reader")).toHaveLength(16)

    expect(schedule.groups).toEqual([{
      id: "group-1",
      members: ["writer-a", "writer-b", ...checks.map((entry) => entry.label)],
      writers: ["writer-a", "writer-b"],
      readers: checks.map((entry) => entry.label),
      orderedWriters: []
    }])

    expect(schedule.isolation.get("writer-a")).toEqual({
      label: "writer-a",
      confined: false,
      isolatedCheckout: false,
      isolatedTmp: false,
      isolatedNetwork: false,
      boundedResources: false,
      atOnceCohort: undefined,
      host: "linux"
    })
    expect(schedule.isolation.get("check-1")).toEqual({
      label: "check-1",
      confined: true,
      isolatedCheckout: true,
      isolatedTmp: true,
      isolatedNetwork: false,
      boundedResources: false,
      atOnceCohort: undefined,
      host: "linux"
    })
  })

  it("preserves ordered writer constraints inside a conflict group alongside 8 independent checks", () => {
    const w1 = target("writer-a", { machine: undefined })
    const w2 = target("writer-b", { machine: undefined, dependencies: ["writer-a"] })
    const checks = Array.from({ length: 8 }, (_, index) => confinedCheck(`check-${index + 1}`))
    const schedule = analyzeSchedule(planOf([w1, w2, ...checks]), true)

    expect(schedule.mode).toBe("exclusive-writers")
    expect([...schedule.exclusiveLabels]).toEqual(["writer-a", "writer-b"])
    expect(schedule.parallelPairs).toBe(28)
    // Ordered writers do not form a conflict edge with each other, only with unordered checks.
    expect(schedule.conflicts).toHaveLength(16)
    expect(schedule.conflicts.every((edge) => edge.reason === "writer-reader")).toBe(true)
    expect(schedule.groups[0]?.orderedWriters).toEqual([{ earlier: "writer-a", later: "writer-b" }])
  })

  it("classifies shared-tree writers and handles transitive chains and cliques cleanly", () => {
    const shared1 = target("tree-1", { machine: undefined })
    const shared2 = target("tree-2", { machine: undefined })
    const shared3 = target("tree-3", { machine: undefined })
    const schedule = analyzeSchedule(planOf([shared1, shared2, shared3]), true)

    expect(schedule.mode).toBe("serial")
    expect(schedule.workflowSerial).toBe(true)
    expect(schedule.maxJobs).toBe(1)
    expect(schedule.exclusiveLabels.size).toBe(0)
    expect(schedule.parallelLabels).toEqual([])
    expect(schedule.conflicts.map((edge) => edge.reason)).toEqual(["shared-tree", "shared-tree", "shared-tree"])
    expect(schedule.groups).toHaveLength(1)
    expect(schedule.groups[0]?.members).toEqual(["tree-1", "tree-2", "tree-3"])
    expect(schedule.isolation.get("tree-1")).toMatchObject({
      confined: false,
      isolatedCheckout: false,
      isolatedTmp: false
    })

    // One machine writer paired with a shared-tree writer still conflicts as `"shared-tree"`.
    const mixed = analyzeSchedule(planOf([target("boxed", { machine: "boxed" }), shared1]), true)
    expect(mixed.conflicts).toEqual([{ left: "boxed", right: "tree-1", reason: "shared-tree" }])

    // Confined checks listed before a shared-tree writer produce the same writer-reader conflict and mode.
    const reversed = analyzeSchedule(
      planOf([confinedCheck("c1"), confinedCheck("c2"), target("w1", { machine: undefined })]),
      true
    )
    expect(reversed.mode).toBe("exclusive-writers")
    expect([...reversed.exclusiveLabels]).toEqual(["w1"])
    expect(reversed.conflicts.every((edge) => edge.reason === "writer-reader")).toBe(true)
  })

  it("tracks transitive dependencies so indirect chains are ordered and do not collide", () => {
    const a = target("a", { machine: undefined })
    const b = target("b", { dependencies: ["a"], machine: undefined })
    const c = target("c", { dependencies: ["b"], machine: undefined })
    const schedule = analyzeSchedule(planOf([a, b, c]), true)

    expect(schedule.mode).toBe("parallel")
    expect(schedule.conflicts).toEqual([])
    expect(schedule.parallelPairs).toBe(0)
  })

  it("keeps disjoint OS conflict components separate and does not mark conflict-free peers exclusive", () => {
    const linuxW1 = target("linux-w1", { host: "linux", machine: undefined })
    const linuxW2 = target("linux-w2", { host: "linux", machine: undefined })
    const linuxC1 = confinedCheck("linux-c1", { host: "linux" })
    const linuxC2 = confinedCheck("linux-c2", { host: "linux" })
    const macW1 = target("mac-w1", { host: "darwin", machine: undefined })
    const macW2 = target("mac-w2", { host: "darwin", machine: undefined })
    const schedule = analyzeSchedule(planOf([linuxW1, linuxW2, linuxC1, linuxC2, macW1, macW2]), true)

    expect(schedule.mode).toBe("exclusive-writers")
    expect(schedule.groups.map((group) => group.id)).toEqual(["group-1", "group-2"])
    expect([...schedule.exclusiveLabels]).toEqual(["linux-w1", "linux-w2", "mac-w1", "mac-w2"])
    expect(schedule.parallelLabels).toEqual(["linux-c1", "linux-c2"])
    expect(schedule.parallelPairs).toBe(1)

    // A solo writer on macOS has no conflicts and stays non-exclusive.
    const soloMac = analyzeSchedule(planOf([linuxW1, linuxW2, linuxC1, linuxC2, macW1]), true)
    expect(soloMac.mode).toBe("exclusive-writers")
    expect([...soloMac.exclusiveLabels]).toEqual(["linux-w1", "linux-w2"])
    expect(soloMac.parallelLabels).toEqual(["linux-c1", "linux-c2", "mac-w1"])
    expect(soloMac.parallelPairs).toBe(1)
  })

  it("accounts for atOnce cohorts and machineTurns when counting parallel pairs", () => {
    const machineCohort = [
      target("a", { job: "t", step: "t:1", atOnce: true, machine: "t" }),
      target("b", { job: "t", step: "t:1", atOnce: true, machine: "t" })
    ]
    const onMachine = analyzeSchedule(planOf(machineCohort), true)
    expect(onMachine.mode).toBe("parallel")
    expect(onMachine.conflicts).toEqual([])
    // Targets on one machine are serialized by `machineTurns` in the runner.
    expect(onMachine.parallelPairs).toBe(0)
    expect(onMachine.isolation.get("a")?.atOnceCohort).toBe(onMachine.isolation.get("b")?.atOnceCohort)

    const treeCohort = [
      target("a", { job: "t", step: "t:1", atOnce: true, machine: undefined }),
      target("b", { job: "t", step: "t:1", atOnce: true, machine: undefined })
    ]
    const onTree = analyzeSchedule(planOf(treeCohort), true)
    expect(onTree.mode).toBe("parallel")
    expect(onTree.parallelPairs).toBe(1)

    // Distinct atOnce cohorts conflict with each other even when both mark `atOnce: true`.
    const distinctPlan = planOf([
      target("a", { job: "t", step: "t:1", atOnce: true, machine: undefined }),
      target("b", { job: "u", step: "u:1", atOnce: true, machine: undefined })
    ])
    const distinctCohorts = analyzeSchedule(distinctPlan, true)
    expect(distinctCohorts.mode).toBe("serial")
    expect(distinctCohorts.conflicts).toEqual([{ left: "a", right: "b", reason: "shared-tree" }])
  })

  it("falls back to serial when ordinary targets cannot actually run concurrently on one host and leg", () => {
    // Windows targets never run in generated CI and must not unlock exclusive-writers mode.
    const winPlan = planOf([
      target("w1", { host: "linux", machine: undefined }),
      target("w2", { host: "linux", machine: undefined }),
      confinedCheck("win-1", { host: "win32" }),
      confinedCheck("win-2", { host: "win32" })
    ])
    const winChecks = analyzeSchedule(winPlan, true)
    expect(winChecks.mode).toBe("serial")
    expect(winChecks.parallelPairs).toBe(0)

    // Mixed runnable + win32 confined check: still only one runnable check, so zero runnable pairs.
    const mixedWinPlan = planOf([
      target("w1", { host: "linux", machine: undefined }),
      confinedCheck("linux-c1", { host: "linux" }),
      confinedCheck("win-c2", { host: "win32" })
    ])
    const mixedWin = analyzeSchedule(mixedWinPlan, true)
    expect(mixedWin.mode).toBe("serial")
    expect(mixedWin.parallelPairs).toBe(0)

    // Ordered confined checks (c1 -> c2) beside a shared-tree writer cannot run concurrently with each other.
    const orderedPlan = planOf([
      target("w1", { machine: undefined }),
      confinedCheck("c1"),
      confinedCheck("c2", { dependencies: ["c1"] })
    ])
    const orderedChecks = analyzeSchedule(orderedPlan, true)
    expect(orderedChecks.mode).toBe("serial")
    expect(orderedChecks.parallelPairs).toBe(0)

    // Disjoint-host confined checks beside a hostless shared-tree writer never run together on one machine.
    const splitHostsPlan = planOf([
      target("w1", { host: undefined, machine: undefined }),
      confinedCheck("c-linux", { host: "linux" }),
      confinedCheck("c-mac", { host: "darwin" })
    ])
    const splitHosts = analyzeSchedule(splitHostsPlan, true)
    expect(splitHosts.mode).toBe("serial")
    expect(splitHosts.parallelPairs).toBe(0)

    // A pinned-host shared-tree writer beside a hostless writer still conflicts (hostless runs on every system).
    const pinnedAndAnyPlan = planOf([
      target("linux-only", { host: "linux", machine: undefined }),
      target("anywhere", { host: undefined, machine: undefined })
    ])
    const pinnedAndAny = analyzeSchedule(pinnedAndAnyPlan, true)
    expect(pinnedAndAny.mode).toBe("serial")
    expect(pinnedAndAny.conflicts).toHaveLength(1)

    // Confined checks on separate workflow legs never share a runner invocation.
    const apartLegsPlan = planOf(
      [target("w1", { machine: undefined }), confinedCheck("c1"), confinedCheck("c2")],
      [legOf("1", ["w1", "c1"]), legOf("2", ["c2"])]
    )
    const apartLegs = analyzeSchedule(apartLegsPlan, true)
    expect(apartLegs.mode).toBe("serial")
    expect(apartLegs.parallelPairs).toBe(0)

    // Confined checks on the same workflow leg do unlock parallel execution without --include-exclusive.
    const sharedLegPlan = planOf(
      [target("w1", { machine: undefined }), confinedCheck("c1"), confinedCheck("c2")],
      [legOf("1", ["w1", "c1", "c2"])]
    )
    const sharedLeg = analyzeSchedule(sharedLegPlan, true)
    expect(sharedLeg.mode).toBe("exclusive-writers")
    expect(sharedLeg.parallelPairs).toBe(1)
  })

  it("ranks targets by Ninja longest remaining dependency chain, transitive fan-out, and plan order", () => {
    // Two equal-depth setups (chain length 2): `wide-setup` unlocks 3 checks, `narrow-setup` unlocks 1.
    // A deeper 3-step chain `deep-1 -> deep-2 -> deep-3` ranks above both under unit weights.
    const targets = [
      confinedCheck("leaf-a"),
      confinedCheck("leaf-b"),
      target("narrow-setup", { rule: "setup" }),
      confinedCheck("narrow-check", { dependencies: ["narrow-setup"] }),
      target("wide-setup", { rule: "setup" }),
      confinedCheck("wide-1", { dependencies: ["wide-setup"] }),
      confinedCheck("wide-2", { dependencies: ["wide-setup"] }),
      confinedCheck("wide-3", { dependencies: ["wide-setup"] }),
      target("deep-1", { rule: "setup" }),
      target("deep-2", { rule: "setup", dependencies: ["deep-1"] }),
      confinedCheck("deep-3", { dependencies: ["deep-2"] })
    ]
    const unit = analyzeSchedule(planOf(targets), true)
    expect(unit.criticalPath.get("deep-1")).toBe(3)
    expect(unit.criticalPath.get("wide-setup")).toBe(2)
    expect(unit.criticalPath.get("narrow-setup")).toBe(2)
    expect(unit.criticalPath.get("leaf-a")).toBe(1)
    expect(unit.rankedLabels.slice(0, 4)).toEqual(["deep-1", "wide-setup", "narrow-setup", "deep-2"])
    expect(unit.rankedLabels.indexOf("leaf-a")).toBeLessThan(unit.rankedLabels.indexOf("leaf-b"))

    // Explicit expected durations follow Ninja's weighted critical path, falling back to 1 for invalid or missing values.
    const durations = new Map<string, number>([
      ["wide-setup", 500],
      ["wide-1", 4000],
      ["wide-2", 1000],
      ["wide-3", 2500],
      ["deep-1", 100],
      ["deep-2", 200],
      ["leaf-a", Number.NaN],
      ["leaf-b", -5],
      ["narrow-setup", 0],
      ["narrow-check", Number.POSITIVE_INFINITY]
    ])
    const timed = analyzeSchedule(planOf(targets), true, durations)
    expect(timed.criticalPath.get("wide-setup")).toBe(4500)
    expect(timed.criticalPath.get("wide-1")).toBe(4000)
    expect(timed.criticalPath.get("wide-3")).toBe(2500)
    expect(timed.criticalPath.get("wide-2")).toBe(1000)
    // `deep-3` is omitted from `durations` and defaults to unit weight 1.
    expect(timed.criticalPath.get("deep-1")).toBe(301)
    // Invalid weights fall back to unit weight 1.
    expect(timed.criticalPath.get("narrow-setup")).toBe(2)
    expect(timed.criticalPath.get("leaf-a")).toBe(1)
    expect(timed.rankedLabels.slice(0, 5)).toEqual(["wide-setup", "wide-1", "wide-3", "wide-2", "deep-1"])
  })
})
