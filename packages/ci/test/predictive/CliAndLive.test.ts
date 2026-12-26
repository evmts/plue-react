import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { check } from "../../src/index.ts"
import { parsePredictArgs } from "../../src/predictive/CliArgs.ts"
import * as Predictive from "../../src/predictive/index.ts"
import { bin, compilerCaches, spawn } from "../cli/repo.ts"
import { makeOwnWith } from "../native/own.ts"
import { commit, git } from "../native/repo.ts"

const sampleObs = (c: number, failed: boolean): Predictive.PredictiveObservation => ({
  commit: `c-${c}`,
  at: 1_700_000_000_000 + c * Predictive.DAY_MS,
  target: failed ? "//:a" : "//:c",
  project: ".",
  files: [failed ? "a.sh" : "c.sh"],
  attempts: failed ? [false] : [true],
  failed,
  flaky: false,
  durationMs: failed ? 500 : 2500,
  graphDistance: failed ? 0 : 2
})

describe("Predictive CI CLI and live full-check shadow/prioritization integration", () => {
  it("parses CLI arguments strictly, rejects --allow-local-skip and rejects invalid options", () => {
    const parsed = parsePredictArgs([
      "evaluate",
      "--dir",
      "/tmp/s",
      "--data",
      "obs.jsonl",
      "--out",
      "m.json",
      "--base",
      "HEAD~1",
      "--stage",
      "pr",
      "--mode",
      "shadow",
      "--provenance",
      "imported-external",
      "--repo",
      "acme/app",
      "--ecosystem",
      "typescript",
      "--holdout",
      "0.3",
      "--seed",
      "42",
      "--json"
    ])
    expect(parsed.subcommand).toBe("evaluate")
    expect(parsed.stage).toBe("pr")
    expect(parsed.mode).toBe("shadow")
    expect(parsed.provenance).toBe("imported-external")
    expect(parsed.holdout).toBe(0.3)
    expect(parsed.seed).toBe(42)
    expect(parsed.json).toBe(true)
    expect(parsePredictArgs(["--help"]).help).toBe(true)
    expect(parsePredictArgs(["--help"]).subcommand).toBe("")
    expect(() => parsePredictArgs(["score", "--allow-local-skip"])).toThrow()
    expect(() => parsePredictArgs(["status", "--stage", "bogus"])).toThrow(/Unknown stage/)
    expect(() => parsePredictArgs(["evaluate", "--history-mode", "bogus"])).toThrow(/Unknown history mode/)
    expect(() => parsePredictArgs(["compare", "--baseline", "a.jsonl", "--provenance", "real-production-ci"])).toThrow(
      /Imported files/
    )
    const impactArgs = parsePredictArgs([
      "impact",
      "--commit",
      "abc123",
      "--base",
      "abc122",
      "--repo-dir",
      "/tmp/repo",
      "--target-index",
      "idx.json",
      "--target-index-dir",
      "idxdir",
      "--targets",
      "//a:test, //b:test",
      "--baseline",
      "b.jsonl",
      "--candidate",
      "c.jsonl",
      "--history-mode",
      "frozen",
      "--json"
    ])
    expect(impactArgs.commit).toBe("abc123")
    expect(impactArgs.repoDir).toBe("/tmp/repo")
    expect(impactArgs.targetIndex).toBe("idx.json")
    expect(impactArgs.targetIndexDir).toBe("idxdir")
    expect(impactArgs.targets).toEqual(["//a:test", "//b:test"])
    expect(impactArgs.baseline).toBe("b.jsonl")
    expect(impactArgs.candidate).toBe("c.jsonl")
    expect(impactArgs.historyMode).toBe("frozen")
    expect(() => parsePredictArgs(["score", "--mode", "bogus"])).toThrow(/Unknown mode/)
    expect(() => parsePredictArgs(["evaluate", "--provenance", "bogus"])).toThrow(/Unknown provenance/)
    expect(() => parsePredictArgs(["evaluate", "--holdout", "1.5"])).toThrow(/holdout/)
    expect(() => parsePredictArgs(["train", "--seed", "1.5"])).toThrow(/seed/)
    expect(() => parsePredictArgs(["status", "--unknown"])).toThrow()
  })

  it("isolates --data training from live store and executes all predict subcommands", async () => {
    const root = makeOwnWith("true")
    const outside = mkdtempSync(join(tmpdir(), "predict-outside-"))
    const storeDir = join(outside, "store")
    const dataFile = join(outside, "data.jsonl")
    const outModel = join(outside, "trained.json")
    const env = { ...compilerCaches, PATH: process.env.PATH ?? "", HOME: outside }

    try {
      mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
      symlinkSync(
        fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
        join(root, "node_modules/@smthrs/targets")
      )
      commit(root, "second", { "a.sh": "true\n# second\n" })

      const obs = Array.from({ length: 12 }, (_, i) => sampleObs(i, i % 3 === 0))
      writeFileSync(dataFile, `${obs.map((o) => JSON.stringify(o)).join("\n")}\n`)
      mkdirSync(storeDir, { recursive: true })
      writeFileSync(join(storeDir, "observations.jsonl"), `${obs.map((o) => JSON.stringify(o)).join("\n")}\n`)

      expect(await Predictive.predict(["--help"], root, env)).toBe(0)
      expect(await Predictive.predict([], root, env)).toBe(0)

      expect(await Predictive.predict(["status"], root, env)).toBe(0)
      expect(await Predictive.predict(["status", "--json"], outside, env)).toBe(0)
      expect(await Predictive.predict(["status", "--dir", storeDir], root, env)).toBe(0)

      expect(await Predictive.predict(["disable", "--dir", storeDir], root, env)).toBe(0)
      expect(await Predictive.predict(["status", "--dir", storeDir], root, env)).toBe(0)
      expect(await Predictive.predict(["enable", "--dir", storeDir], root, env)).toBe(0)
      expect(await Predictive.predict(["enable", "--dir", storeDir, "--json"], root, env)).toBe(0)

      // P0-2 regression: --data WITHOUT --out MUST fail and never touch live store model.json!
      expect(await Predictive.predict(["train", "--dir", storeDir, "--data", dataFile], root, env)).toBe(2)
      expect(existsSync(join(storeDir, "model.json"))).toBe(false)

      // Passing dataset trained to isolated --out file
      const passingDataFile = join(outside, "passing.jsonl")
      const passingObs: Array<Predictive.PredictiveObservation> = []
      const pkgs = ["pkg/a", "pkg/b", "pkg/c", "pkg/d", "pkg/e", "pkg/f", "pkg/g", "pkg/h"]
      for (let c = 0; c < 220; c++) {
        const at = 1_700_000_000_000 + Math.floor((c * 20 * Predictive.DAY_MS) / 219)
        const idx = c % pkgs.length
        const isFail = c % 2 === 0
        for (let p = 0; p < pkgs.length; p++) {
          const failed = isFail && p === idx
          passingObs.push({
            commit: `p-${String(c).padStart(4, "0")}`,
            at,
            target: `//${pkgs[p]}:unit`,
            project: pkgs[p]!,
            files: [`${pkgs[idx]}/src/x.ts`],
            attempts: failed ? [false] : [true],
            failed,
            flaky: false,
            durationMs: failed ? 500 : 3000,
            graphDistance: p === idx ? 0 : 2
          })
        }
      }
      writeFileSync(passingDataFile, `${passingObs.map((o) => JSON.stringify(o)).join("\n")}\n`)

      // Train from live store observations, and train from --data strictly to isolated --out
      expect(await Predictive.predict(["train", "--dir", storeDir, "--seed", "7"], root, env)).toBe(0)
      expect(
        await Predictive.predict(
          ["train", "--dir", storeDir, "--data", passingDataFile, "--out", outModel, "--seed", "7"],
          root,
          env
        )
      ).toBe(0)
      expect(
        await Predictive.predict(
          ["train", "--dir", storeDir, "--data", dataFile, "--out", outModel + ".other", "--json"],
          root,
          env
        )
      ).toBe(0)
      expect(await Predictive.predict(["status", "--dir", storeDir, "--json"], root, env)).toBe(0)

      if (process.platform !== "win32") {
        expect(statSync(join(root, ".git")).isDirectory()).toBe(true)
      }

      const current = join(storeDir, "model.json")
      const original = readFileSync(current)
      const alias = join(outside, "alias")
      symlinkSync(storeDir, alias, "junction")
      for (const destination of [current, join(alias, "model.json"), outModel]) {
        expect(
          await Predictive.predict(["train", "--dir", storeDir, "--data", dataFile, "--out", destination], root, env)
        ).toBe(destination === outModel ? 4 : 2)
        expect(readFileSync(current)).toEqual(original)
      }
      writeFileSync(current, readFileSync(outModel))
      expect(await Predictive.predict(["status", "--dir", storeDir], root, env)).toBe(4)
      const relabeled = JSON.parse(readFileSync(outModel, "utf8"))
      relabeled.receipt.provenance = "real-local-workspace"
      writeFileSync(current, JSON.stringify(relabeled))
      expect(await Predictive.predict(["status", "--dir", storeDir], root, env)).toBe(4)
      writeFileSync(current, original)
      for (const source of ["real-local-workspace", "real-production-ci"]) {
        expect(() => parsePredictArgs(["evaluate", "--data", dataFile, "--provenance", source])).toThrow(/Imported/)
      }
      // Evaluate from store and from --data (text, default imported-external provenance and explicit provenance JSON)
      expect(await Predictive.predict(["evaluate", "--dir", storeDir], root, env)).toBe(0)
      expect(await Predictive.predict(["evaluate", "--dir", storeDir, "--data", dataFile, "--json"], root, env)).toBe(0)
      expect(
        await Predictive.predict(
          [
            "evaluate",
            "--dir",
            storeDir,
            "--data",
            dataFile,
            "--provenance",
            "controlled-synthetic",
            "--seed",
            "7",
            "--json"
          ],
          root,
          env
        )
      ).toBe(0)

      // Score in real git+Smithers workspace (dirty defaults to HEAD, explicit --base, dirty working tree, text & JSON)
      writeFileSync(join(root, "a.sh"), "true # dirty\n")
      expect(await Predictive.predict(["score", "--dir", storeDir], root, env)).toBe(0)
      expect(
        await Predictive.predict(
          ["score", "--dir", storeDir, "--base", "HEAD", "--stage", "local", "--mode", "select", "--json"],
          root,
          env
        )
      ).toBe(0)

      // Score in a 1-commit git repo without WORKSPACE.ts AND in a true --bare git repo (git status fails -> diffUnknown)
      const singleCommitRepo = mkdtempSync(join(outside, "single-git-"))
      git(singleCommitRepo, "init", "--quiet")
      git(singleCommitRepo, "config", "user.email", "test@example.com")
      git(singleCommitRepo, "config", "user.name", "Test")
      writeFileSync(join(singleCommitRepo, "README.md"), "hi\n")
      git(singleCommitRepo, "add", "README.md")
      git(singleCommitRepo, "commit", "--quiet", "-m", "init")
      expect(await Predictive.predict(["score", "--dir", storeDir], singleCommitRepo, env)).toBe(4)

      const missingPlan = await spawn(bin, ["check", "--predict", "--json"], singleCommitRepo, env)
      expect(missingPlan.code).toBe(4)
      expect(missingPlan.stderr).toContain("Predictive plan unavailable or empty. Running the full graph.")
      expect(missingPlan.stderr).toContain("No valid check receipt")

      const bareGit = join(outside, "true-bare.git")
      git(outside, "clone", "--bare", "--quiet", singleCommitRepo, bareGit)
      expect(await Predictive.predict(["score", "--dir", storeDir, "--json"], bareGit, env)).toBe(4)

      // Error handling paths
      const malformedFile = join(outside, "malformed.jsonl")
      writeFileSync(malformedFile, "bad-json\n{}\n")
      expect(
        await Predictive.predict(["train", "--dir", storeDir, "--data", malformedFile, "--out", outModel], root, env)
      ).toBe(4)
      expect(await Predictive.predict(["unknown-cmd", "--dir", storeDir], root, env)).toBe(2)
      expect(await Predictive.predict(["status", "--stage", "bad"], root, env)).toBe(2)
      expect(
        await Predictive.predict(
          ["train", "--dir", storeDir, "--data", join(outside, "missing.jsonl"), "--out", outModel],
          root,
          env
        )
      ).toBe(4)
      expect(await Predictive.predict(["score", "--dir", storeDir], outside, env)).toBe(4)
      expect(
        await Predictive.predict(
          ["train", "--dir", storeDir, "--data", dataFile, "--out", join(outside, "no-such-dir/m.json")],
          root,
          env
        )
      ).toBe(4)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  }, 420_000)

  it(
    "preserves full deterministic execution in live smithers-ci check across all stages, flags and kill switch (P0-1, P0-4, P1-5)",
    async () => {
      const root = makeOwnWith("true")
      const home = mkdtempSync(join(tmpdir(), "predict-live-home-"))
      try {
        mkdirSync(join(root, "node_modules/@smthrs"), { recursive: true })
        symlinkSync(
          fileURLToPath(new URL("../../node_modules/@smthrs/targets", import.meta.url)),
          join(root, "node_modules/@smthrs/targets")
        )
        const env = { ...compilerCaches, HOME: home, PATH: process.env.PATH ?? "" }

        // 1. Live shadow run executes all 3 checks and records full-verification telemetry privately
        const shadow = await spawn(bin, ["check", "--shadow", "--json"], root, env)
        expect(shadow.code, shadow.stderr).toBe(0)
        const shadowJson = JSON.parse(shadow.stdout)
        expect(shadowJson.predictive.effectiveMode).toBe("shadow")
        expect(shadowJson.predictive.fallbackReason).toContain("diff unavailable")
        expect(shadowJson.predictive.skippedCount).toBe(0)
        expect(shadowJson.predictive.snapshotMs).toBeGreaterThanOrEqual(0)
        expect(shadowJson.results).toHaveLength(3)
        expect(git(root, "status", "--porcelain").trim()).toBe("")

        const gitDir = git(root, "rev-parse", "--absolute-git-dir").trim()
        const predDir = join(gitDir, "smithers-ci", "predictive")
        const obsLines = readFileSync(join(predDir, "observations.jsonl"), "utf8").trim().split("\n")
        expect(obsLines.length).toBeGreaterThanOrEqual(3)
        const verLines = readFileSync(join(predDir, "verifications.jsonl"), "utf8").trim().split("\n")
        expect(verLines.length).toBeGreaterThanOrEqual(3)
        const firstVer = JSON.parse(verLines[0]!)
        expect(firstVer.runId).toEqual(expect.any(String))
        expect(firstVer.runId).toBe(JSON.parse(obsLines[0]!).runId)
        expect(firstVer.fullVerification).toBe(true)
        expect(firstVer.stage).toBe("local")
        expect(typeof firstVer.modelDigest).toBe("string")

        // 2. P0-1: Even with a fresh local model, --predict NEVER skips required checks (runs all 3 in shadow + prioritize)
        // Give this check a parent revision so lack of a diff cannot trigger a separate fallback.
        commit(root, "change a", { "a.sh": "true\n# changed\n" })
        const now = Date.now()
        const seededObs: Array<Predictive.PredictiveObservation> = [
          { ...sampleObs(1, true), at: now - 180_000 },
          { ...sampleObs(2, false), at: now - 120_000 },
          { ...sampleObs(3, false), at: now - 60_000, target: "//:b", files: ["b.sh"] }
        ]
        const freshModel = Predictive.trainPredictiveModel(seededObs, Predictive.defaultPredictiveConfig, {
          numTrees: 4
        })
        writeFileSync(join(predDir, "model.json"), JSON.stringify(freshModel, null, 2))
        const predictRun = await spawn(
          bin,
          ["check", "--predict", "--stage", "local", "--no-cache", "--json"],
          root,
          env
        )
        expect(predictRun.code, predictRun.stderr).toBe(0)
        const predictJson = JSON.parse(predictRun.stdout)
        expect(predictJson.predictive.requestedMode).toBe("prioritize")
        expect(predictJson.predictive.effectiveMode).toBe("shadow")
        expect(predictJson.predictive.fallback).toBe(false)
        expect(predictRun.stderr).not.toContain("skipping is disabled")
        expect(predictJson.predictive.skippedCount).toBe(0)
        expect(predictJson.results).toHaveLength(3)
        expect(predictJson.results.every((r: { status: string }) => r.status === "ran")).toBe(true)

        // 3. P0-4: Explicit --stage local CANNOT downgrade release detection, and --shadow beats --predict
        const releaseOverrideAttempt = await spawn(
          bin,
          ["check", "--predict", "--shadow", "--stage", "local", "--no-cache", "--json"],
          root,
          { ...env, GITHUB_EVENT_NAME: "release" }
        )
        expect(releaseOverrideAttempt.code, releaseOverrideAttempt.stderr).toBe(0)
        const relJson = JSON.parse(releaseOverrideAttempt.stdout)
        expect(relJson.predictive.stage).toBe("release")
        expect(relJson.predictive.requestedMode).toBe("shadow")
        expect(relJson.predictive.effectiveMode).toBe("prioritize")
        expect(relJson.predictive.skippedCount).toBe(0)
        expect(relJson.results).toHaveLength(3)

        // 4. P0-4: Generic CI=true defaults to merge (never local) and --allow-local-skip is rejected
        const ciPush = await spawn(bin, ["check", "--predict", "--json"], root, { ...env, CI: "true" })
        expect(ciPush.code, ciPush.stderr).toBe(0)
        expect(JSON.parse(ciPush.stdout).predictive.stage).toBe("merge")
        expect(await check(["--predict", "--allow-local-skip"], root, env)).toBe(2)

        // 5. One-setting kill switch disables predictive CI immediately
        const killed = await spawn(bin, ["check", "--predict", "--no-cache", "--json"], root, {
          ...env,
          SMITHERS_PREDICTIVE_CI: "0"
        })
        expect(killed.code, killed.stderr).toBe(0)
        const killedJson = JSON.parse(killed.stdout)
        expect(killedJson.predictive.effectiveMode).toBe("off")
        expect(killedJson.predictive.fallback).toBe(true)
        expect(killedJson.predictive.skippedCount).toBe(0)

        // 6. CLI bin dispatches `smithers-ci predict status --json`
        const cliStatus = await spawn(bin, ["predict", "status", "--json"], root, env)
        expect(cliStatus.code, cliStatus.stderr).toBe(0)
        expect(JSON.parse(cliStatus.stdout).observationsCount).toBeGreaterThanOrEqual(3)

        // Large changes bypass optional analysis. All checks must still run.
        const files = Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`change-${i}.ts`, "export {}\n"]))
        commit(root, "oversized change", files)
        expect(await check(["--shadow", "--no-cache"], root, env)).toBe(0)
        const full = await spawn(bin, ["check", "--shadow", "--no-cache", "--json"], root, env)
        expect(full.code, full.stderr).toBe(0)
        expect(JSON.parse(full.stdout).results).toHaveLength(3)
        expect(JSON.parse(full.stdout).predictive).toBeUndefined()
        expect(await Predictive.predict(["score"], root, env)).toBe(4)

        // 7. Invalid --stage is a usage error
        expect(await check(["--stage", "invalid"], root, env)).toBe(2)
      } finally {
        rmSync(root, { recursive: true, force: true })
        rmSync(home, { recursive: true, force: true })
      }
    },
    420_000
  )

  it("executes predict impact, enrich (with store isolation) and paired compare subcommands", async () => {
    const root = makeOwnWith("true")
    const outside = mkdtempSync(join(tmpdir(), "predict-cli-impact-"))
    const storeDir = join(outside, "store")
    const env = { ...compilerCaches, PATH: process.env.PATH ?? "", HOME: outside }

    try {
      const idxPath = join(outside, "target-index.json")
      writeFileSync(
        idxPath,
        JSON.stringify([
          {
            label: "//:a",
            package: ".",
            rule: "Shell.Test",
            cacheable: true,
            dependencies: [],
            inputs: [{ kind: "file", path: "a.sh" }]
          },
          {
            label: "//:b",
            package: ".",
            rule: "Shell.Test",
            cacheable: true,
            dependencies: ["//:a"],
            inputs: [{ kind: "file", path: "b.sh" }]
          }
        ])
      )
      const c2 = commit(root, "edit a", { "a.sh": "true\n# changed\n" })

      expect(await Predictive.predict(["impact", "--commit", "missing-revision"], root, env)).toBe(2)
      expect(await Predictive.predict(["impact", "--base", "HEAD^", "--targets", "//:unrelated"], root, env)).toBe(0)
      expect(await Predictive.predict(["impact", "--commit", "HEAD^"], root, env)).toBe(0)
      writeFileSync(join(outside, c2 + ".json"), readFileSync(idxPath))
      // predict impact (both text and json)
      expect(
        await Predictive.predict(["impact", "--commit", c2, "--target-index", idxPath, "--repo-dir", root], root, env)
      )
        .toBe(0)
      expect(
        await Predictive.predict(
          ["impact", "--commit", c2, "--target-index", idxPath, "--targets", "//:a,//:b", "--json"],
          root,
          env
        )
      ).toBe(0)

      // predict enrich requires --data and --out outside the live store
      expect(await Predictive.predict(["enrich", "--dir", storeDir], root, env)).toBe(2)
      const rawPath = join(outside, "raw.jsonl")
      const enrichedPath = join(outside, "enriched.jsonl")
      const shallow = join(outside, "shallow")
      git(root, "clone", "--quiet", "--no-local", "--depth=1", root, shallow)
      expect(await Predictive.predict(["impact", "--json"], shallow, env)).toBe(4)
      expect(await Predictive.predict(["impact", "--base", "HEAD", "--json"], shallow, env)).toBe(0)
      const unresolved = { ...sampleObs(1, false), commit: c2 }
      writeFileSync(rawPath, JSON.stringify(unresolved) + "\n")
      const output = join(outside, "unresolved.jsonl")
      const result = await spawn(bin, ["predict", "enrich", "--data", rawPath, "--out", output, "--json"], shallow, env)
      expect(result.code, result.stderr).toBe(0)
      expect(JSON.parse(result.stdout)).toMatchObject({ commitsEnriched: 0, commitsUnresolved: 1 })
      expect(JSON.parse(readFileSync(output, "utf8"))).toEqual(unresolved)
      const obs: Array<Predictive.PredictiveObservation> = Array.from({ length: 16 }, (_, i) => ({
        ...sampleObs(i, i % 3 === 0),
        commit: i === 15 ? c2 : `hist-${i}`,
        target: i % 2 === 0 ? "//:a" : "//:b",
        graphDistance: -1
      }))
      writeFileSync(rawPath, `${obs.map((o) => JSON.stringify(o)).join("\n")}\n`)
      mkdirSync(storeDir, { recursive: true })
      expect(
        await Predictive.predict(
          ["enrich", "--dir", storeDir, "--data", rawPath, "--out", join(storeDir, "bad.jsonl")],
          root,
          env
        )
      ).toBe(2)

      expect(
        await Predictive.predict(
          [
            "enrich",
            "--dir",
            storeDir,
            "--data",
            rawPath,
            "--out",
            enrichedPath,
            "--target-index-dir",
            outside,
            "--repo-dir",
            root,
            "--json"
          ],
          root,
          env
        )
      ).toBe(0)
      expect(
        await Predictive.predict(
          ["enrich", "--data", rawPath, "--out", enrichedPath, "--target-index", idxPath],
          root,
          env
        )
      ).toBe(2)
      const enrichedLines = readFileSync(enrichedPath, "utf8").trim().split("\n").map((l) => JSON.parse(l))
      expect(enrichedLines).toHaveLength(16)
      expect(enrichedLines[15].graphDistance).toBe(1) // //:b depends on //:a

      // Text mode enrich (empty input also handled cleanly)
      const emptyIn = join(outside, "empty.jsonl")
      const emptyOut = join(outside, "empty-out.jsonl")
      writeFileSync(emptyIn, "")
      expect(await Predictive.predict(["enrich", "--dir", storeDir, "--data", emptyIn, "--out", emptyOut], root, env))
        .toBe(0)

      // predict compare requires --baseline and --candidate
      expect(await Predictive.predict(["compare", "--dir", storeDir], root, env)).toBe(2)
      const mismatched = join(outside, "different.jsonl")
      writeFileSync(mismatched, "")
      expect(await Predictive.predict(["compare", "--baseline", rawPath, "--candidate", mismatched], root, env)).toBe(4)
      expect(
        await Predictive.predict(
          [
            "compare",
            "--dir",
            storeDir,
            "--baseline",
            rawPath,
            "--candidate",
            enrichedPath,
            "--holdout",
            "0.3",
            "--stage",
            "pr",
            "--seed",
            "7",
            "--history-mode",
            "streaming"
          ],
          root,
          env
        )
      ).toBe(0)
      expect(
        await Predictive.predict(
          ["compare", "--dir", storeDir, "--baseline", rawPath, "--candidate", enrichedPath, "--json"],
          root,
          env
        )
      ).toBe(0)
    } finally {
      rmSync(root, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })
})
