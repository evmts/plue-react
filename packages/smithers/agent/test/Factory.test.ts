import { Journal, JournalEvent } from "@smthrs/journal"
import * as TestJournal from "@smthrs/journal/test/TestJournal"
import { Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { AgentFiles, GenerationEvidence as Evidence } from "../src/index.ts"

const options = {
  name: "factory",
  reads: ["docs/spec.md"],
  writes: ["src/widget.ts", "src/widget.d.ts"],
  prompt: "Implement the widget module.",
  seat: "host:writer-primary",
  system: ["Use mounted inputs."]
}

describe("AgentFiles", () => {
  it("constructs a hard-bounded action and snapshots the caller's paths", () => {
    const writes = [...options.writes]
    const job = AgentFiles.make({ ...options, writes })
    writes.push("extra")
    expect(job.path).toBe("src/widget.ts")
    expect(job.reads).toEqual(options.reads)
    expect(job.writes).toEqual(options.writes)
    expect(job.prompt).toBe(options.prompt)
    expect(job.action.successSchema).toBe(Schema.String)
    expect(job.action.fileBoundary).toMatchObject({ boundaryMode: "hard", writeSet: options.writes })
    expect(job.layer).toBeDefined()
    expect(job.node).toBeDefined()
  })

  it.each([
    "",
    "   ",
    "../escape.ts",
    "src/../escape.ts",
    "./src/alias.ts",
    "src/./alias.ts",
    "src//double.ts",
    "/etc/passwd",
    "~/secret.ts",
    "C:/win.ts",
    "src\\win.ts",
    "src/dir/",
    "src/*.ts",
    "src/?.ts",
    "src/[ab].ts",
    "src/{a,b}.ts",
    "!src/a.ts",
    "src/+(a|b).ts",
    "src/CON.ts",
    "src/file.",
    ".git/config"
  ])("rejects invalid or non-portable path %j", (file) => {
    expect(() => AgentFiles.make({ ...options, writes: [file] })).toThrow()
    expect(() => AgentFiles.make({ ...options, reads: [file] })).toThrow()
  })

  it("rejects overlapping writers, ambiguous reads and duplicate action ids", () => {
    const first = AgentFiles.make(options)
    const second = (file: string) => AgentFiles.make({ ...options, name: "second", writes: [file] })
    for (const path of ["src/widget.ts", "SRC/Widget.ts", "src", "src/widget.ts/file", "DOCS/spec.md"]) {
      expect(() => AgentFiles.assertDisjoint([first, second(path)])).toThrow()
    }
    expect(() => AgentFiles.assertDisjoint([first, { ...second("ok"), action: first.action }])).toThrow()
    expect(() => AgentFiles.make({ ...options, writes: [] })).toThrow()
    expect(() => AgentFiles.make({ ...options, seat: "auto" })).toThrow()
    AgentFiles.assertDisjoint([first, second("src/other.ts")])
  })
})

const hash = Evidence.digestText
const file = (body: string) => ({ path: "main.rs", sha256: hash(body) })
const request = {
  executionId: "one",
  action: "a",
  model: "model",
  prompt: "private instructions",
  task: "private task",
  system: "private policy",
  inputs: [file("before")],
  outputs: [file("after")]
}
const run = Effect.runSync
const receipt = run(Evidence.createReceipt(request))
const raw = run(Evidence.createEvidence(receipt))
const check = {
  checkId: "native",
  executableSha256: hash("executable"),
  result: "pass" as const,
  output: "private report",
  inputs: request.outputs
}

describe("GenerationEvidence", () => {
  it("retains original identity over repeated reuse and requires an exact match", () => {
    const second = run(Evidence.reuseReceipt(receipt, { ...request, executionId: "two" }))
    const third = run(Evidence.reuseReceipt(second, { ...request, executionId: "three" }))
    expect(third.origin).toEqual({ executionId: "one", reused: true, priorReceiptDigest: second.receiptDigest })
    for (
      const change of [
        { model: "other" },
        { action: "b" },
        { prompt: "changed" },
        { system: "changed" },
        { task: "changed" },
        { inputs: [] },
        { inputs: [file("different")] },
        { outputs: [file("different")] },
        { outputs: [] },
        { outputs: [file("after"), file("after")] },
        { executionId: "one" }
      ]
    ) {
      expect(() => run(Evidence.reuseReceipt(receipt, { ...request, executionId: "new", ...change }))).toThrow()
    }
  })

  it("invalidates prior checks on repair and rejects altered bindings", () => {
    expect(raw.status).toBe("unverified")
    const passed = run(Evidence.addVerification(raw, check))
    expect(passed.status).toBe("raw")
    expect(() => run(Evidence.addVerification(passed, check))).toThrow()
    expect(run(Evidence.addVerification(raw, { ...check, result: "fail" })).status).toBe("failed")
    const inputs = [file("fixed")]
    const reviewed = run(
      Evidence.addRepair(passed, { reason: "review", patch: "private diff", repairedOutputs: inputs })
    )
    expect(reviewed.checks).toEqual([])
    expect(reviewed.status).toBe("unverified")
    expect(() => run(Evidence.addVerification(reviewed, check))).toThrow()
    const fixed = run(Evidence.addVerification(reviewed, { ...check, inputs }))
    expect(fixed.status).toBe("repaired")
    for (
      const change of [
        { extra: 1 },
        { status: "raw" },
        { generation: { ...receipt, model: "other" } },
        { repairs: [] },
        { checks: [{ ...fixed.checks[0], executableSha256: hash("other") }] },
        { effectiveOutputs: request.outputs },
        { executionId: "two" }
      ]
    ) expect(() => run(Evidence.verifyEvidence({ ...fixed, ...change }))).toThrow()
  })

  it("persists digest-only companion evidence with idempotent delivery", async () => {
    const rows = await Effect.runPromise(
      Effect.gen(function*() {
        yield* Evidence.emit(raw)
        yield* Evidence.emit(raw)
        yield* Evidence.emit(yield* Evidence.addVerification(raw, check), 1)
        return yield* Evidence.readFromJournal("one")
      }).pipe(Effect.provide(TestJournal.layer()))
    )
    expect(rows.map((row) => row.status)).toEqual(["unverified", "raw"])
    expect(JSON.stringify(rows)).not.toContain("private")
  })
})

describe("GenerationEvidence guards", () => {
  it("sorts independent files and rejects noncanonical or ambiguous bindings", () => {
    const files = ["b", "a", "c"].map((path) => ({ path, sha256: hash(path) }))
    const sorted = run(Evidence.createReceipt({ ...request, outputs: files }))
    expect(sorted.outputs.map((f) => f.path)).toEqual(["a", "b", "c"])
    expect(() => run(Evidence.verifyReceipt({ ...sorted, outputs: files }))).toThrow()
    expect(() => run(Evidence.verifyReceipt(null))).toThrow()
    expect(() => run(Evidence.verifyReceipt({ ...receipt, action: " a" }))).toThrow()
    expect(() => run(Evidence.verifyReceipt({ ...receipt, origin: { ...receipt.origin, reused: true } }))).toThrow()
    expect(() => run(Evidence.createReceipt({ ...request, prompt: " " }))).toThrow()
    expect(() => run(Evidence.createReceipt({ ...request, inputs: [{ path: "x", sha256: "bad" }] }))).toThrow()
  })

  it("rejects missing repair and verification data or a disconnected repair chain", () => {
    const repair = { reason: "review", patch: "change", repairedOutputs: [file("after2")] }
    const fixed = run(Evidence.addRepair(raw, repair))
    for (const bad of [{ patch: "" }, { repairedOutputs: request.outputs }]) {
      expect(() => run(Evidence.addRepair(raw, { ...repair, ...bad }))).toThrow()
    }
    for (const change of [{ baseOutputsDigest: hash("other") }, { changedPaths: ["other"] }]) {
      expect(() => run(Evidence.verifyEvidence({ ...fixed, repairs: [{ ...fixed.repairs[0], ...change }] }))).toThrow()
    }
    const proof = run(Evidence.addVerification(raw, check))
    expect(() => run(Evidence.addVerification(raw, { ...check, output: "" }))).toThrow()
    expect(() =>
      run(Evidence.verifyEvidence({ ...proof, checks: [{ ...proof.checks[0], inputsDigest: hash("other") }] }))
    ).toThrow()
  })

  it("rejects incomplete pages, invalid sequence numbers and cross-action events", async () => {
    const truncated = Journal.layerNoop({ entries: () => Effect.succeed({ entries: [], hasMore: true }) })
    await expect(Effect.runPromise(Evidence.readFromJournal("one").pipe(Effect.provide(truncated)))).rejects.toThrow()
    await expect(Effect.runPromise(Evidence.emit(raw, -1).pipe(Effect.provide(truncated)))).rejects.toThrow()
    const program = Effect.gen(function*() {
      const journal = yield* Journal.Journal
      yield* journal.emitDurableUnfenced(
        new JournalEvent.Input({
          runId: JournalEvent.companionRunId("generation", "one"),
          sourceId: JournalEvent.SourceId.make("other"),
          eventType: Evidence.eventType,
          payload: raw
        })
      )
      return yield* Evidence.readFromJournal("one")
    })
    await expect(Effect.runPromise(program.pipe(Effect.provide(TestJournal.layer())))).rejects.toThrow(
      /different action/
    )
  })
})
