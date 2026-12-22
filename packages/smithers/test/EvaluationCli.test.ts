import { CaseExecutor, Suite } from "@smthrs/evals"
import { Effect } from "effect"
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import * as Binding from "../agent/scorers/src/Binding.ts"
import * as Scorer from "../agent/scorers/src/Scorer.ts"
import { spawnNodeSync } from "./support/node-child.ts"

import * as CliError from "../src/CliError.ts"
import { createEvalCli } from "../src/evaluation/EvalCli.ts"
import * as Evaluation from "../src/evaluation/Evaluation.ts"

const roots: Array<string> = []
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })))
})
const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "smthrs-eval-cli-"))
  roots.push(root)
  return root
}
const serve = async (root: string, args: Array<string>) => {
  let output = ""
  let code = 0
  await createEvalCli().serve([...args, "--root", root, "--json"], {
    stdout: (value) => {
      output += value
    },
    exit: (value) => {
      code = value
    }
  })
  return { code, output, json: JSON.parse(output) }
}

const result = async (score: number): Promise<Evaluation.RunArtifact> => {
  const target = { name: "eval-cli-target" }
  const scorer = Scorer.make({
    id: "cli/evaluation/exact",
    version: "1",
    name: "exact",
    score: () => Effect.succeed({ score })
  })
  const suite = await Effect.runPromise(Suite.make({
    name: "cli-exact",
    concurrency: 1,
    cases: [{ name: "first", input: 42, expected: 42 }],
    bindings: [Binding.make({ scorer, appliesTo: target })]
  }))
  return Evaluation.execute(
    suite,
    CaseExecutor.make((entry) =>
      Effect.succeed({ output: entry.input, stepKey: `step-${score}`, latencyMs: 0, target })
    ),
    {
      runId: `run-${score}`,
      at: "2026-09-04T00:00:00.000Z"
    }
  )
}

describe("evaluation CLI", () => {
  it("baseline process names an existing output and replaces it only with --force", async () => {
    const root = await fixture()
    const file = join(root, "baseline.json")
    const run = join(root, "run.json")
    const executable = fileURLToPath(new URL("../src/bin.ts", import.meta.url))
    const invoke = (...flags: Array<string>) =>
      spawnNodeSync([
        "--no-warnings",
        executable,
        "eval",
        "baseline",
        run,
        "--root",
        root,
        "--output",
        file,
        ...flags
      ], { cwd: root, encoding: "utf8", timeout: 60_000 })
    await writeFile(run, JSON.stringify(await result(1)))
    const first = invoke("--json")
    expect(first.status, first.stdout + first.stderr).toBe(0)
    const original = await readFile(file, "utf8")
    await writeFile(run, JSON.stringify(await result(0)))
    const refused = invoke("--json")
    expect(refused.status, refused.stdout + refused.stderr).toBe(1)
    expect(JSON.parse(refused.stdout)).toMatchObject({
      code: "eval_baseline_exists",
      message: `${file} already exists; rerun with --force to replace it`
    })
    expect(await readFile(file, "utf8")).toBe(original)
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
    const forced = invoke("--force", "--json")
    expect(forced.status, forced.stdout + forced.stderr).toBe(0)
    expect(await readFile(file, "utf8")).toBe(await Evaluation.baseline(await result(0)))
    expect((await readdir(root)).filter((name) => name.endsWith(".tmp"))).toEqual([])
  }, 240_000)

  it("CLI runs three trials and reports pass@k", async () => {
    const root = await fixture()
    await mkdir(join(root, "evals"))
    // Named from this file, not the process cwd: vitest runs from `packages/smithers`.
    const base = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "")
    const effectPath = createRequire(import.meta.url).resolve("effect/Effect")
    await writeFile(
      join(root, "evals", "trials.eval.ts"),
      [
        `import * as Effect from "${effectPath}"`,
        `import * as Flow from "${base}/packages/smithers/flows/core/src/Flow.ts"`,
        `import * as Scorer from "${base}/packages/smithers/agent/scorers/src/Scorer.ts"`,
        `import * as Binding from "${base}/packages/smithers/agent/scorers/src/Binding.ts"`,
        `import * as CaseExecutor from "${base}/packages/smithers/agent/evals/src/CaseExecutor.ts"`,
        "const target = ({ name: 'trial-target' })",
        "const scorer = Scorer.make({ id: 'cli/trials', version: '1', name: 'trial', score: ({ output }) => Effect.succeed({ score: output }) })",
        "export const suite = { name: 'trials', concurrency: 1, cases: [{ name: 'one', input: 1 }], bindings: [Binding.make({ scorer, appliesTo: target })] }",
        "let calls = 0",
        "export const executor = CaseExecutor.make(() => Effect.sync(() => ({ output: ++calls % 3 === 0 ? 0 : 1, stepKey: 'step', latencyMs: 0, target })))"
      ].join("\n")
    )
    const run = await serve(root, ["run", "trials", "--trials", "3", "--k", "2"])
    expect(run.code, run.output).toBe(0)
    expect(run.output).toContain("pass@1")
    expect(run.output).toContain("pass@2")
    const saved = JSON.parse(await readFile(Evaluation.runPath(root, run.json.runId), "utf8"))
    expect(saved.cases[0].trials).toMatchObject({ n: 3, passes: 2, passAtK: 1 })
    expect(saved.observations).toHaveLength(3)
  })

  it.each(["output", "run-id"])("run names an existing %s file as a user refusal", async (collision) => {
    const root = await fixture()
    await mkdir(join(root, "evals"))
    const base = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "")
    const effectPath = createRequire(import.meta.url).resolve("effect/Effect")
    await writeFile(
      join(root, "evals", "collision.eval.ts"),
      [
        `import * as Effect from "${effectPath}"`,
        `import * as CaseExecutor from "${base}/packages/smithers/agent/evals/src/CaseExecutor.ts"`,
        `import { writeFileSync } from "node:fs"`,
        `writeFileSync(${JSON.stringify(join(root, "imported"))}, "imported")`,
        "export const suite = { name: 'collision', concurrency: 1, cases: [{ name: 'one', input: 1 }], bindings: [] }",
        "export const executor = CaseExecutor.make(() => Effect.succeed({ output: 1, stepKey: 'step', latencyMs: 0, target: { name: 'target' } }))"
      ].join("\n")
    )
    const file = collision === "output" ? join(root, "existing.json") : Evaluation.runPath(root, "reused")
    await mkdir(join(file, ".."), { recursive: true })
    await writeFile(file, "original")
    const flags = collision === "output" ? ["--output", "existing.json"] : ["--run-id", "reused"]
    const refused = await serve(root, ["run", "collision", ...flags])
    expect(refused.code, refused.output).toBe(5)
    expect(refused.json).toMatchObject({
      code: "eval_run_exists",
      message: `${file} already exists; pass another --${collision} or remove it`
    })
    if (collision === "run-id") expect(await readdir(root)).not.toContain("imported")
    expect(refused.output).not.toContain("Not your fault")
    expect(await readFile(file, "utf8")).toBe("original")
    // A blocked parent is an unexpected write failure, not an existing destination.
    if (collision === "output") {
      const failed = await serve(root, ["run", "collision", "--output", "existing.json/child.json"])
      expect(failed.code, failed.output).toBe(5)
      expect(failed.json).toMatchObject({
        code: "eval_run_failed",
        message: expect.stringContaining("Diagnostics: ")
      })
    }
  })

  it("lists shipped fixed suites installed in a consumer project", async () => {
    // 595b6abc moved these modules beside their owners. Discovery deliberately
    // reads only a consumer's evals/, not arbitrary executable repository files.
    // The old recommender suite was retired with packages/backend in 82b5490d.
    const root = await fixture()
    const shipped = [
      ["agent/agent", "../agent/regression/agent.eval.ts"],
      [
        "review-seeded-bugs/review-seeded-bugs",
        "../../../.smithers/flows/review/seeded-bugs/review-seeded-bugs.eval.ts"
      ]
    ] as const
    for (const [name, source] of shipped) {
      const destination = join(root, "evals", `${name}.eval.ts`)
      await mkdir(join(destination, ".."), { recursive: true })
      await copyFile(fileURLToPath(new URL(source, import.meta.url)), destination)
    }
    const listed = await serve(root, ["list"])
    expect(listed.code, listed.output).toBe(0)
    expect(listed.json.suites).toEqual(shipped.map(([name]) => ({
      name,
      file: join(root, "evals", `${name}.eval.ts`)
    })))
  })

  it("discovers suite metadata without importing modules", async () => {
    const root = await fixture()
    await mkdir(join(root, "evals", "nested"), { recursive: true })
    await writeFile(join(root, "evals", "nested", "unsafe.eval.ts"), "throw new Error(\"must not import\")")
    const listed = await serve(root, ["list"])
    expect(listed.code, listed.output).toBe(0)
    expect(listed.output).toContain("nested/unsafe")
    expect(await readdir(root)).toEqual(["evals"])
  })

  it("executes real scorers, roundtrips artifacts, baselines and detects regressions", async () => {
    const root = await fixture()
    const good = await result(1)
    expect(good.observations[0]).toMatchObject({ kind: "score", score: 1 })
    await Evaluation.writeJson(Evaluation.runPath(root, good.runId), JSON.stringify(good))
    const baseline = await serve(root, ["baseline", good.runId])
    expect(baseline.code, baseline.output).toBe(0)
    const equal = await serve(root, ["compare", good.runId])
    expect(equal.code, equal.output).toBe(0)
    const bad = await result(0)
    await Evaluation.writeJson(Evaluation.runPath(root, bad.runId), JSON.stringify(bad))
    const regression = await serve(root, ["compare", bad.runId, "--output", "comparison.json"])
    expect(regression.code, regression.output).toBe(1)
    expect(regression.output).toContain("eval_regression")
    expect(JSON.parse(await readFile(join(root, "comparison.json"), "utf8")).report.regressions).toHaveLength(1)
    const refusal = await serve(root, ["baseline", bad.runId])
    expect(refusal.code).toBe(1)
    expect((await serve(root, ["compare", good.runId])).code).toBe(0)
  })

  it("roundtrips a .json run identity even when a root JSON file has the same name", async () => {
    const root = await fixture()
    const run = { ...await result(1), runId: "accepted.json" }
    await Evaluation.writeJson(Evaluation.runPath(root, run.runId), JSON.stringify(run))
    expect(await Evaluation.readRun(root, run.runId)).toEqual(run)
    const other = await result(0)
    await writeFile(join(root, run.runId), JSON.stringify(other))
    expect(await Evaluation.readRun(root, run.runId)).toEqual(run)
    expect(await Evaluation.readRun(root, `./${run.runId}`)).toEqual(other)
    await writeFile(join(root, "saved run.json"), JSON.stringify(other))
    expect(await Evaluation.readRun(root, "saved run.json")).toEqual(other)
    expect((await serve(root, ["baseline", run.runId])).code).toBe(0)
    expect((await serve(root, ["compare", run.runId])).code).toBe(0)
  })

  it("does not turn missing observations or failed cases into a passing baseline", async () => {
    const root = await fixture()
    const inconclusive = { ...await result(1), observations: [] }
    await Evaluation.writeJson(Evaluation.runPath(root, "inconclusive"), JSON.stringify(inconclusive))
    expect((await serve(root, ["baseline", "inconclusive"])).code).toBe(1)
    const invalid = await serve(root, ["run", "missing.eval.ts"])
    expect(invalid.code).toBe(2)
    expect(invalid.output).toContain("eval_run_failed")
    expect(invalid.json.message).toContain("is not a suite module under")
  })

  it("answers operator mistakes with exit 2 and the sentence that names the fix", async () => {
    const root = await fixture()
    await mkdir(join(root, "evals"))
    await writeFile(join(root, "evals", "same.eval.mjs"), "throw new Error(\"must not import\")")
    await writeFile(join(root, "evals", "same.eval.js"), "throw new Error(\"must not import\")")
    const ambiguous = await serve(root, ["run", "same"])
    expect(ambiguous.code, ambiguous.output).toBe(2)
    expect(ambiguous.json).toMatchObject({
      code: "eval_run_failed",
      message: "Ambiguous evaluation suite same; specify its file"
    })
    expect(ambiguous.output).not.toContain("must not import")
    const runId = await serve(root, ["run", "same.eval.mjs", "--run-id", "../escape"])
    expect(runId.code, runId.output).toBe(2)
    expect(runId.json.message).toBe("Run IDs must contain only letters, digits, '.', '_' or '-'")
    const baselineId = await serve(root, ["baseline", "bad id"])
    expect(baselineId.code, baselineId.output).toBe(2)
    expect(baselineId.json.code).toBe("eval_baseline_failed")
  })

  it("names a missing or unreadable saved run without leaking the file-system or parser text", async () => {
    const root = await fixture()
    const missing = await serve(root, ["compare", "absent"])
    expect(missing.code, missing.output).toBe(5)
    expect(missing.json).toMatchObject({
      code: "eval_run_not_found",
      message: `No saved evaluation run at ${Evaluation.runPath(root, "absent")}; run the suite first`
    })
    expect(missing.output).not.toMatch(/ENOENT|no such file/)
    await writeFile(join(root, "broken.json"), "{ not json")
    const broken = await serve(root, ["baseline", "broken.json"])
    expect(broken.code, broken.output).toBe(1)
    expect(broken.json).toMatchObject({
      code: "eval_run_invalid",
      message: `${join(root, "broken.json")} is not a saved evaluation run`
    })
    expect(broken.output).not.toMatch(/Unexpected|JSON|position/)
    const good = await result(1)
    await writeFile(join(root, "wrong.json"), JSON.stringify({ ...good, version: 2 }))
    const wrong = await serve(root, ["compare", "wrong.json"])
    expect(wrong.code, wrong.output).toBe(5)
    expect(wrong.json.message).toBe(`${join(root, "wrong.json")} is not a saved evaluation run`)
    expect(wrong.output).not.toMatch(/invalid_literal|expected|Zod/i)
  })

  it("names a missing baseline and refuses an incomplete run as one", async () => {
    const root = await fixture()
    const good = await result(1)
    await Evaluation.writeJson(Evaluation.runPath(root, good.runId), JSON.stringify(good))
    const noBaseline = await serve(root, ["compare", good.runId])
    expect(noBaseline.code, noBaseline.output).toBe(5)
    expect(noBaseline.json.message).toBe(
      `No baseline at ${Evaluation.defaultBaselinePath(root, good.suite)}; write one with eval baseline`
    )
    expect(noBaseline.output).not.toMatch(/ENOENT|no such file/)
    await Evaluation.writeJson(Evaluation.runPath(root, "empty"), JSON.stringify({ ...good, observations: [] }))
    const incomplete = await serve(root, ["baseline", "empty"])
    expect(incomplete.code, incomplete.output).toBe(1)
    expect(incomplete.json).toMatchObject({
      code: "eval_run_incomplete",
      message: "Cannot commit an incomplete or inconclusive evaluation as a baseline"
    })
  })

  it("publishes artifacts without replacement or leftover temporary files", async () => {
    const root = await fixture()
    const file = join(root, "result.json")
    await Evaluation.writeJson(file, "{\"original\":true}")
    await expect(Evaluation.writeJson(file, "replacement")).rejects.toMatchObject({ code: "EEXIST" })
    expect(await readFile(file, "utf8")).toBe("{\"original\":true}")
    expect(await readdir(root)).toEqual(["result.json"])
    expect(() => Evaluation.runPath(root, "../escape")).toThrow(CliError.UsageError)
    expect(() => Evaluation.localRoot({ root, remote: "https://example.invalid" })).toThrow("--remote")
  })
})
