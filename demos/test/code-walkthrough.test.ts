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

  it("loads the checked-in ci-cli-walkthrough spec and extracts codeHighlights", () => {
    const demoDir = resolve(import.meta.dirname, "../features/ci-cli-walkthrough")
    const { spec, codeHighlights } = loadWalkthroughSpec(demoDir, "walkthrough.json")
    assert.equal(spec.steps.length, 2)
    assert.equal(codeHighlights.length, 2)
    assert.equal(codeHighlights[0].file, "packages/ci/bin/smithers-ci.mjs")
    assert.equal(codeHighlights[1].file, "packages/ci/src/cli/main.vibe")
  })

  it("builds a clean VHS runner tape for the API adapter", () => {
    const tape = buildApiRunnerTape({
      rawVideoPath: "/tmp/api-raw.mp4",
      command: "node demos/features/sample/e2e.mjs",
      banner: "MCP API E2E"
    })
    assert.match(tape, /Output "\/tmp\/api-raw\.mp4"/)
    assert.match(tape, /Set Width 1560/)
    assert.match(tape, /node demos\/features\/sample\/e2e\.mjs/)
  })
})
