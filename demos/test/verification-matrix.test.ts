import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import type { DemoManifest } from "../harness/schema.ts"
import {
  evaluateDemoFreshness,
  generateVerificationMatrix,
  loadBenchmarkCorpusSummary,
  PILLAR_KEYS,
  verifyEvidencePath
} from "../harness/verification-matrix.ts"

const REPO_ROOT = resolve(import.meta.dirname, "../..")

describe("6-pillar verification matrix generator", () => {
  it("generates all 11 flows with 100% verified repository evidence paths", () => {
    const matrix = generateVerificationMatrix({ repoRoot: REPO_ROOT })
    assert.equal(matrix.schemaVersion, 1)
    assert.equal(matrix.flows.length, 11)
    assert.equal(matrix.summary.totalFlows, 11)
    assert.equal(
      matrix.summary.repoEvidence.verifiedPaths,
      matrix.summary.repoEvidence.totalDeclaredPaths,
      "All seeded repository evidence paths must exist on disk"
    )
    assert.ok(matrix.summary.overallScorePct > 0 && matrix.summary.overallScorePct <= 100)
    assert.ok(matrix.summary.releaseGate.p0Gaps > 0)
    assert.equal(matrix.summary.releaseGate.status, "blocked")

    for (const key of PILLAR_KEYS) {
      const rollup = matrix.summary.pillarRollup[key]
      assert.equal(rollup.pass + rollup.partial + rollup.gap, matrix.flows.length)
    }
  })

  it("loads the real 18-repo predictive & caching benchmark corpus", () => {
    const bench = loadBenchmarkCorpusSummary(REPO_ROOT)
    assert.equal(bench.corpusRepoCount, 18)
    assert.equal(bench.repos.length, 18)
    assert.equal(bench.staticallyEligibleRepos, 5)
    assert.ok(bench.highlights.some((h) => h.id === "tinycloud-sdk" && h.metric.includes("5.25x")))
    assert.ok(bench.highlights.some((h) => h.id === "whatsabi-local" && h.metric.includes("12.56x")))
    assert.equal(bench.structuralBlockers.length, 6)
  })

  it("links recorded demos and enriches codeHighlights with What & Why from walkthrough.json", () => {
    const matrix = generateVerificationMatrix({ repoRoot: REPO_ROOT })
    const ciFlow = matrix.flows.find((f) => f.id === "ci-inventory-apply")
    assert.ok(ciFlow)
    const walkthrough = ciFlow.linkedDemos.find((d) => d.id === "ci-cli-walkthrough")
    if (walkthrough) {
      assert.equal(walkthrough.codeHighlights.length, 2)
      assert.ok(walkthrough.codeHighlights[0]?.what && walkthrough.codeHighlights[0].what.length > 10)
      assert.ok(walkthrough.codeHighlights[0]?.why && walkthrough.codeHighlights[0].why.length > 10)
    }
  })

  it("detects unrecorded and stale demos accurately", () => {
    const fakeManifest: DemoManifest = {
      schemaVersion: 1,
      id: "ci-cli-walkthrough",
      title: "Walkthrough",
      summary: "Summary",
      lane: "ci",
      category: "code-walkthrough",
      adapter: "code-walkthrough",
      featureSrcs: ["packages/ci/bin/smithers-ci.mjs"],
      narration: [
        {
          id: "c1",
          startSeconds: 0,
          endSeconds: 5,
          durationSeconds: 5,
          text: "Test",
          ttsProvider: "say"
        }
      ],
      artifacts: {
        mp4: "demos/out/does-not-exist.mp4",
        gif: "demos/out/does-not-exist.gif",
        vtt: "demos/out/does-not-exist.vtt",
        posterPng: "demos/out/does-not-exist.png"
      },
      durationSeconds: 5,
      resolution: { width: 1920, height: 1080 },
      fps: 30,
      streams: { videoCodec: "h264", audioCodec: "aac", hasAudio: true, sampleRateHz: 48000 },
      generatedAt: "2026-12-18T00:00:00.000Z",
      gitSha: "deadbeef",
      contentHash: "0000000000000000"
    }

    const missingResult = evaluateDemoFreshness(REPO_ROOT, fakeManifest)
    assert.equal(missingResult.freshness, "unrecorded")

    const tmp = mkdtempSync(join(tmpdir(), "smithers-freshness-"))
    try {
      const dummyMp4 = join(tmp, "dummy.mp4")
      writeFileSync(dummyMp4, "fake-mp4")
      const staleResult = evaluateDemoFreshness(REPO_ROOT, {
        ...fakeManifest,
        artifacts: { ...fakeManifest.artifacts, mp4: dummyMp4 }
      })
      assert.equal(staleResult.freshness, "stale")
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it("verifies file, directory, and missing evidence paths cleanly", () => {
    const dirResult = verifyEvidencePath(REPO_ROOT, "demos/harness")
    assert.equal(dirResult.exists, true)
    assert.equal(dirResult.kind, "dir")
    assert.ok((dirResult.fileCount ?? 0) > 0)

    const fileResult = verifyEvidencePath(REPO_ROOT, "demos/PACKAGE.ts")
    assert.equal(fileResult.exists, true)
    assert.equal(fileResult.kind, "file")

    const missingResult = verifyEvidencePath(REPO_ROOT, "demos/nonexistent-file-xyz.ts")
    assert.equal(missingResult.exists, false)
    assert.equal(missingResult.kind, "missing")
  })
})
