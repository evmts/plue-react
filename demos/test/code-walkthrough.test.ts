import assert from "node:assert/strict"
import { resolve } from "node:path"
import { describe, it } from "node:test"
import { buildApiRunnerTape } from "../harness/adapters/api.ts"
import {
  highlightCodeLineHtml,
  loadWalkthroughSpec,
  renderWalkthroughSlideHtml,
  sliceCodeLines
} from "../harness/adapters/code-walkthrough.ts"

describe("code-walkthrough & api adapters", () => {
  it("slices exact highlighted lines with dimmed surrounding context", () => {
    const source = Array.from({ length: 20 }, (_, i) => `const line${i + 1} = ${i + 1}`).join("\n")
    const sliced = sliceCodeLines(source, 8, 10, 2)
    assert.deepEqual(sliced.map((line) => line.lineNumber), [6, 7, 8, 9, 10, 11, 12])
    assert.deepEqual(
      sliced.filter((line) => line.highlighted).map((line) => line.lineNumber),
      [8, 9, 10]
    )
    assert.deepEqual(
      sliced.filter((line) => !line.highlighted).map((line) => line.lineNumber),
      [6, 7, 11, 12]
    )
  })

  it("syntax-highlights TypeScript and VibeLang tokens safely", () => {
    const html = highlightCodeLineHtml("export effect function rootOf(dir: string) { return \"ok\" // fast }")
    assert.match(html, /class="tok-keyword">export<\/span>/)
    assert.match(html, /class="tok-keyword">effect<\/span>/)
    assert.match(html, /class="tok-string">&quot;ok&quot;<\/span>/)
    assert.match(html, /class="tok-comment">\/\/ fast \}<\/span>/)
  })

  it("renders a complete 1920x1080 engineering code-walkthrough slide HTML", () => {
    const html = renderWalkthroughSlideHtml({
      demoTitle: "Smithers CI Architecture",
      lane: "ci",
      stepIndex: 0,
      totalSteps: 2,
      step: {
        id: "step-1",
        file: "packages/ci/src/cli/main.vibe",
        startLine: 27,
        endLine: 31,
        badge: "Core Invariant",
        title: "Git Root Discovery",
        what: "Resolves repository root cleanly.",
        why: "Keeps commands deterministic from any subdirectory."
      },
      lines: [
        { lineNumber: 27, text: "export effect function rootOf(directory: string) {", highlighted: true },
        { lineNumber: 28, text: "  return directory", highlighted: true }
      ],
      captionText: "rootOf anchors every CLI command to the git checkout root."
    })
    assert.match(html, /width:\s*1920px/)
    assert.match(html, /What This Code Does/)
    assert.match(html, /Why It Is Designed This Way/)
    assert.match(html, /L27–L31/)
    assert.match(html, /code-row active/)
  })

  it("loads all checked-in walkthrough specs and extracts codeHighlights", () => {
    const ciDir = resolve(import.meta.dirname, "../features/ci-cli-walkthrough")
    const ci = loadWalkthroughSpec(ciDir, "walkthrough.json")
    assert.equal(ci.spec.steps.length, 2)
    assert.equal(ci.codeHighlights.length, 2)
    assert.equal(ci.codeHighlights[0].file, "packages/ci/bin/smithers-ci.mjs")
    assert.equal(ci.codeHighlights[1].file, "packages/ci/src/cli/main.vibe")

    const funnel = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/onboarding-to-paying-funnel"),
      "walkthrough.json"
    )
    assert.equal(funnel.spec.steps.length, 6)
    assert.equal(funnel.codeHighlights[0].file, "apps/sh/index.html")
    assert.equal(funnel.codeHighlights[5].file, "apps/mvp/worker/billing/BillingFlows.vibe")

    const predictor = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/predictor-sgrd-walkthrough"),
      "walkthrough.json"
    )
    assert.equal(predictor.spec.steps.length, 6)
    assert.equal(predictor.codeHighlights[0].file, "packages/ci/src/predictive/Gbdt.ts")
    assert.equal(predictor.codeHighlights[3].file, "packages/ci/src/predictive/Policy.ts")
    assert.equal(predictor.codeHighlights[5].file, "packages/ci/src/predictive/Calibrate.ts")

    const gifts = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/gifts-lean-fuzz-walkthrough"),
      "walkthrough.json"
    )
    assert.equal(gifts.spec.steps.length, 5)
    assert.equal(gifts.codeHighlights[0].file, "apps/sh/spec/lean/cloud_gifts/CloudGifts.lean")
    assert.equal(gifts.codeHighlights[4].file, "apps/sh/test/CloudGift.fuzz.test.ts")

    const decompose = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/decompose-render-walkthrough"),
      "walkthrough.json"
    )
    assert.equal(decompose.spec.steps.length, 6)
    assert.equal(decompose.codeHighlights[0].file, "packages/ci/src/decompose/Plan.vibe")
    assert.equal(decompose.codeHighlights[3].file, "packages/ci/src/decompose/Tsc.ts")
    assert.equal(decompose.codeHighlights[5].file, "packages/ci/src/generate/Render.ts")

    const confinement = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/confinement-security-walkthrough"),
      "walkthrough.json"
    )
    assert.equal(confinement.spec.steps.length, 5)
    assert.equal(confinement.codeHighlights[0].file, "packages/smithers/build/targets/src/SafeFs.ts")
    assert.equal(confinement.codeHighlights[4].file, "packages/smithers/build/targets/src/JobKeeper.ts")

    const mvp = loadWalkthroughSpec(
      resolve(import.meta.dirname, "../features/mvp-workbench-tour"),
      "walkthrough.json"
    )
    assert.equal(mvp.spec.steps.length, 5)
    assert.equal(mvp.codeHighlights[0].file, "lean/smithers-state/SmithersState/Sync.lean")
    assert.equal(mvp.codeHighlights[4].file, "apps/mvp/src/bootStages.vibe")
  })

  it("builds a clean VHS runner tape for the API adapter", () => {
    const tape = buildApiRunnerTape({
      rawVideoPath: "/tmp/api-raw.mp4",
      command: "node demos/features/sample/e2e.mjs",
      banner: "MCP API E2E",
      sleepSeconds: 25
    })
    assert.match(tape, /Output "\/tmp\/api-raw\.mp4"/)
    assert.match(tape, /Set Width 1560/)
    assert.match(tape, /node demos\/features\/sample\/e2e\.mjs/)
    assert.match(tape, /Sleep 25s/)
  })
})
