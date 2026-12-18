import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, it } from "node:test"
import { buildDemoCatalog } from "../harness/catalog.ts"
import {
  computeDemoContentHash,
  type DemoManifest,
  parseDemoSpec,
  parseNarrationScript,
  parseWalkthroughSpec
} from "../harness/schema.ts"

describe("demo harness schema & catalog", () => {
  it("parses valid demo.json specs across all 4 adapters", () => {
    for (const adapter of ["vhs", "ui", "api", "code-walkthrough"] as const) {
      const spec = parseDemoSpec({
        id: `sample-${adapter}`,
        title: "Sample Demo",
        summary: "Short summary.",
        lane: "ci",
        category: adapter === "code-walkthrough" ? "code-walkthrough" : "cli",
        adapter,
        entry: "entry.file",
        narration: "narration.json",
        featureSrcs: ["packages/ci/bin/smithers-ci.mjs"]
      })
      assert.equal(spec.adapter, adapter)
      assert.equal(spec.featureSrcs.length, 1)
    }
  })

  it("rejects invalid ids, adapters, and empty featureSrcs", () => {
    assert.throws(
      () =>
        parseDemoSpec({
          id: "Not_Kebab",
          title: "Bad",
          summary: "Bad",
          lane: "ci",
          category: "cli",
          adapter: "vhs",
          entry: "record.tape",
          narration: "narration.json",
          featureSrcs: ["a.ts"]
        }),
      /kebab-case/
    )
    assert.throws(
      () =>
        parseDemoSpec({
          id: "good-id",
          title: "Bad",
          summary: "Bad",
          lane: "ci",
          category: "cli",
          adapter: "unknown",
          entry: "record.tape",
          narration: "narration.json",
          featureSrcs: ["a.ts"]
        }),
      /invalid adapter/
    )
    assert.throws(
      () =>
        parseDemoSpec({
          id: "good-id",
          title: "Bad",
          summary: "Bad",
          lane: "ci",
          category: "cli",
          adapter: "vhs",
          entry: "record.tape",
          narration: "narration.json",
          featureSrcs: []
        }),
      /featureSrcs/
    )
  })

  it("validates narration cues and rejects duplicate cue ids", () => {
    const ok = parseNarrationScript({
      cues: [
        { id: "intro", atSeconds: 0.5, text: "Welcome to Smithers." },
        { id: "outro", atSeconds: 4.0, text: "All checks pass." }
      ]
    })
    assert.equal(ok.cues.length, 2)
    assert.throws(
      () =>
        parseNarrationScript({
          cues: [
            { id: "dup", atSeconds: 0, text: "One" },
            { id: "dup", atSeconds: 2, text: "Two" }
          ]
        }),
      /duplicate cue id/
    )
  })

  it("validates walkthrough line ranges", () => {
    const spec = parseWalkthroughSpec({
      steps: [
        {
          id: "s1",
          file: "packages/ci/bin/smithers-ci.mjs",
          startLine: 10,
          endLine: 20,
          title: "Entry",
          what: "Loads CLI",
          why: "Fast cold start"
        }
      ]
    })
    assert.equal(spec.steps.length, 1)
    assert.throws(
      () =>
        parseWalkthroughSpec({
          steps: [
            {
              id: "bad",
              file: "a.ts",
              startLine: 30,
              endLine: 10,
              title: "Broken",
              what: "x",
              why: "y"
            }
          ]
        }),
      /invalid line range/
    )
  })

  it("changes contentHash when a feature source file changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "demo-hash-"))
    try {
      writeFileSync(join(dir, "a.ts"), "export const v = 1\n")
      const h1 = computeDemoContentHash(dir, ["a.ts"], ["vhs"])
      const h2 = computeDemoContentHash(dir, ["a.ts"], ["vhs"])
      assert.equal(h1, h2)
      writeFileSync(join(dir, "a.ts"), "export const v = 2\n")
      const h3 = computeDemoContentHash(dir, ["a.ts"], ["vhs"])
      assert.notEqual(h1, h3)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it("aggregates manifests into a deterministic Company Brain Review App catalog", () => {
    const makeManifest = (
      id: string,
      category: DemoManifest["category"],
      adapter: DemoManifest["adapter"]
    ): DemoManifest => ({
      schemaVersion: 1,
      id,
      title: id,
      summary: "summary",
      lane: "ci",
      category,
      adapter,
      featureSrcs: ["packages/ci/bin/smithers-ci.mjs"],
      narration: [],
      artifacts: {
        mp4: `demos/out/${id}/${id}.mp4`,
        gif: `demos/out/${id}/${id}.gif`,
        vtt: `demos/out/${id}/${id}.vtt`,
        posterPng: `demos/out/${id}/${id}.poster.png`
      },
      durationSeconds: 12.4,
      resolution: { width: 1920, height: 1080 },
      fps: 30,
      streams: { videoCodec: "h264", audioCodec: "aac", hasAudio: true, sampleRateHz: 48000 },
      generatedAt: "2026-12-18T00:00:00.000Z",
      gitSha: "abc1234",
      contentHash: "deadbeef01234567"
    })

    const catalog = buildDemoCatalog(
      [
        makeManifest("z-walkthrough", "code-walkthrough", "code-walkthrough"),
        makeManifest("a-cli", "cli", "vhs")
      ],
      "abc1234"
    )
    assert.equal(catalog.schemaVersion, 1)
    assert.equal(catalog.totalDemos, 2)
    assert.deepEqual(catalog.demos.map((d) => d.id), ["a-cli", "z-walkthrough"])
    assert.equal(catalog.byCategory.cli, 1)
    assert.equal(catalog.byCategory["code-walkthrough"], 1)
    assert.equal(catalog.byAdapter.vhs, 1)
    assert.equal(catalog.byAdapter["code-walkthrough"], 1)
  })
})
