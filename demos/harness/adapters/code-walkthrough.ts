import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
  type CodeHighlight,
  type CodeWalkthroughSpec,
  type CodeWalkthroughStep,
  parseWalkthroughSpec,
  type ResolvedNarrationCue
} from "../schema.ts"
import type { AdapterCaptureResult, AdapterContext } from "./vhs.ts"

/**
 * One extracted source line ready for code-walkthrough rendering.
 *
 * @since 1.0.0
 */
export interface SlicedCodeLine {
  readonly lineNumber: number
  readonly text: string
  readonly highlighted: boolean
}

/**
 * Reads a repository source file and slices the requested line range plus
 * dimmed surrounding context lines.
 *
 * @since 1.0.0
 */
export const sliceCodeLines = (
  sourceText: string,
  startLine: number,
  endLine: number,
  contextLines = 4
): ReadonlyArray<SlicedCodeLine> => {
  const allLines = sourceText.replace(/\r\n/g, "\n").split("\n")
  const total = allLines.length
  const clampedStart = Math.max(1, Math.min(startLine, total))
  const clampedEnd = Math.max(clampedStart, Math.min(endLine, total))
  const from = Math.max(1, clampedStart - Math.max(0, contextLines))
  const to = Math.min(total, clampedEnd + Math.max(0, contextLines))
  const result: Array<SlicedCodeLine> = []
  for (let lineNum = from; lineNum <= to; lineNum++) {
    result.push({
      lineNumber: lineNum,
      text: allLines[lineNum - 1] ?? "",
      highlighted: lineNum >= clampedStart && lineNum <= clampedEnd
    })
  }
  return result
}

const escapeHtml = (value: string): string =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&#39;")

const KEYWORDS = new Set([
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "def",
  "default",
  "deriving",
  "effect",
  "else",
  "enum",
  "exact",
  "export",
  "extends",
  "false",
  "finally",
  "fn",
  "for",
  "fork",
  "from",
  "function",
  "if",
  "impl",
  "import",
  "in",
  "inductive",
  "interface",
  "let",
  "match",
  "namespace",
  "new",
  "null",
  "omega",
  "provide",
  "pub",
  "rcases",
  "readonly",
  "return",
  "simp",
  "struct",
  "structure",
  "switch",
  "theorem",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "use",
  "while",
  "yield"
])

const TOKEN_REGEX =
  /(\/\/.*$|\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-z_][A-Za-z0-9_]*\b)/g

/**
 * Lightweight, zero-dependency syntax highlighter for TypeScript, VibeLang,
 * JavaScript, Rust, and JSON code-walkthrough slides.
 *
 * @since 1.0.0
 */
export const highlightCodeLineHtml = (line: string): string => {
  if (line.length === 0) return "&nbsp;"
  let out = ""
  let lastIndex = 0
  for (const match of line.matchAll(TOKEN_REGEX)) {
    const token = match[0]
    const index = match.index ?? 0
    if (index > lastIndex) {
      out += escapeHtml(line.slice(lastIndex, index))
    }
    let cls = ""
    if (token.startsWith("//") || token.startsWith("/*")) {
      cls = "tok-comment"
    } else if (token.startsWith("\"") || token.startsWith("'") || token.startsWith("`")) {
      cls = "tok-string"
    } else if (/^\d/.test(token)) {
      cls = "tok-number"
    } else if (KEYWORDS.has(token)) {
      cls = "tok-keyword"
    } else if (/^[A-Z]/.test(token)) {
      cls = "tok-type"
    }
    out += cls.length > 0 ? `<span class="${cls}">${escapeHtml(token)}</span>` : escapeHtml(token)
    lastIndex = index + token.length
  }
  if (lastIndex < line.length) {
    out += escapeHtml(line.slice(lastIndex))
  }
  return out
}

/**
 * Renders one 1920x1080 dark-studio engineering code-walkthrough slide as
 * self-contained HTML/CSS (left: syntax-highlighted source with dimmed context
 * & glowing focus band; right: What & Why engineering cards; bottom: synced
 * narrator caption bar).
 *
 * @since 1.0.0
 */
export const renderWalkthroughSlideHtml = (input: {
  readonly demoTitle: string
  readonly lane: string
  readonly stepIndex: number
  readonly totalSteps: number
  readonly step: CodeWalkthroughStep
  readonly lines: ReadonlyArray<SlicedCodeLine>
  readonly captionText: string
}): string => {
  const stepNumber = input.stepIndex + 1
  const pct = Math.round((stepNumber / Math.max(1, input.totalSteps)) * 100)
  const maxCols = Math.max(60, ...input.lines.map((line) => line.text.length))
  const totalLines = Math.max(1, input.lines.length)
  const fontByWidth = Math.floor(1040 / (maxCols * 0.61))
  const fontByHeight = Math.floor(630 / (totalLines * 1.44))
  const codeFontSize = Math.max(12, Math.min(18, fontByWidth, fontByHeight))
  const codeLineHeight = totalLines > 24 ? 1.34 : 1.46
  const codeRows = input.lines
    .map((line) => {
      const rowClass = line.highlighted ? "code-row active" : "code-row dim"
      return `<div class="${rowClass}"><span class="ln">${line.lineNumber}</span><span class="src">${
        highlightCodeLineHtml(line.text)
      }</span></div>`
    })
    .join("\n")

  const stepDots = Array.from({ length: input.totalSteps }, (_, idx) => {
    const cls = idx === input.stepIndex ? "pill current" : idx < input.stepIndex ? "pill done" : "pill"
    return `<span class="${cls}"></span>`
  }).join("")

  return `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<style>
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body {
    width: 1920px;
    height: 1080px;
    background: radial-gradient(circle at 12% 10%, #151b2b 0%, #0b0e14 55%, #090b10 100%);
    color: #e6edf3;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", "Helvetica Neue", sans-serif;
    overflow: hidden;
  }
  .frame {
    width: 1920px;
    height: 1080px;
    padding: 36px 56px 28px 56px;
    display: flex;
    flex-direction: column;
    gap: 22px;
  }
  .header {
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .title-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .eyebrow {
    display: flex;
    align-items: center;
    gap: 10px;
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 15px;
    color: #7dd3fc;
    text-transform: uppercase;
    letter-spacing: 0.08em;
  }
  .eyebrow .dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: #38bdf8;
    box-shadow: 0 0 12px rgba(56, 189, 248, 0.9);
  }
  .headline {
    font-size: 32px;
    font-weight: 700;
    letter-spacing: -0.02em;
    color: #f8fafc;
  }
  .step-meta {
    display: flex;
    align-items: center;
    gap: 14px;
  }
  .step-pills {
    display: flex;
    gap: 8px;
  }
  .pill {
    width: 28px;
    height: 6px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.22);
  }
  .pill.done { background: rgba(56, 189, 248, 0.55); }
  .pill.current { width: 48px; background: #38bdf8; }
  .step-counter {
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 16px;
    color: #94a3b8;
  }
  .body {
    flex: 1;
    display: grid;
    grid-template-columns: 1.9fr 1fr;
    gap: 26px;
    min-height: 0;
  }
  .editor {
    background: #0f141d;
    border: 1px solid rgba(148, 163, 184, 0.2);
    border-radius: 16px;
    overflow: hidden;
    display: flex;
    flex-direction: column;
    box-shadow: 0 18px 50px rgba(0, 0, 0, 0.45);
  }
  .editor-bar {
    height: 48px;
    padding: 0 20px;
    background: #141a26;
    border-bottom: 1px solid rgba(148, 163, 184, 0.14);
    display: flex;
    align-items: center;
    justify-content: space-between;
  }
  .traffic {
    display: flex;
    gap: 8px;
    align-items: center;
  }
  .traffic span {
    width: 12px;
    height: 12px;
    border-radius: 50%;
  }
  .traffic .r { background: #f87171; }
  .traffic .y { background: #fbbf24; }
  .traffic .g { background: #34d399; }
  .filepath {
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 16px;
    color: #e2e8f0;
  }
  .lines-badge {
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 14px;
    padding: 4px 10px;
    border-radius: 8px;
    background: rgba(56, 189, 248, 0.14);
    border: 1px solid rgba(56, 189, 248, 0.35);
    color: #7dd3fc;
  }
  .code-pane {
    padding: 14px 0;
    font-family: "Menlo", "SF Mono", monospace;
    font-size: ${codeFontSize}px;
    line-height: ${codeLineHeight};
    overflow: hidden;
  }
  .code-row {
    display: flex;
    padding: 2px 22px 2px 0;
    white-space: pre;
    border-left: 4px solid transparent;
  }
  .code-row.dim {
    opacity: 0.34;
  }
  .code-row.active {
    background: rgba(56, 189, 248, 0.11);
    border-left-color: #38bdf8;
    opacity: 1;
  }
  .ln {
    width: 68px;
    text-align: right;
    padding-right: 20px;
    color: #64748b;
    user-select: none;
    flex-shrink: 0;
  }
  .code-row.active .ln {
    color: #7dd3fc;
    font-weight: 600;
  }
  .src { color: #e6edf3; }
  .tok-keyword { color: #c084fc; font-weight: 600; }
  .tok-type { color: #60a5fa; }
  .tok-string { color: #86efac; }
  .tok-comment { color: #64748b; font-style: italic; }
  .tok-number { color: #fbbf24; }
  .sidebar {
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  .card {
    background: rgba(18, 24, 36, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.2);
    border-radius: 16px;
    padding: 26px 28px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }
  .card.why {
    border-color: rgba(129, 140, 248, 0.38);
    background: rgba(24, 28, 48, 0.92);
  }
  .card-label {
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 14px;
    letter-spacing: 0.08em;
    text-transform: uppercase;
    color: #38bdf8;
  }
  .card.why .card-label { color: #a5b4fc; }
  .card-title {
    font-size: 25px;
    font-weight: 700;
    color: #f8fafc;
    line-height: 1.25;
  }
  .card-body {
    font-size: 20px;
    line-height: 1.5;
    color: #cbd5e1;
  }
  .badge-pill {
    align-self: flex-start;
    font-family: "Menlo", "SF Mono", monospace;
    font-size: 13px;
    padding: 4px 10px;
    border-radius: 999px;
    background: rgba(52, 211, 153, 0.14);
    border: 1px solid rgba(52, 211, 153, 0.35);
    color: #6ee7b7;
  }
  .caption-bar {
    background: rgba(15, 19, 28, 0.95);
    border: 1px solid rgba(148, 163, 184, 0.22);
    border-radius: 14px;
    padding: 18px 28px;
    font-size: 25px;
    line-height: 1.38;
    color: #f8fafc;
    text-align: center;
  }
  .progress {
    height: 4px;
    border-radius: 999px;
    background: rgba(148, 163, 184, 0.16);
    overflow: hidden;
  }
  .progress-fill {
    width: ${pct}%;
    height: 100%;
    background: linear-gradient(90deg, #38bdf8, #818cf8);
  }
</style>
</head>
<body>
  <div class="frame">
    <div class="header">
      <div class="title-group">
        <div class="eyebrow"><span class="dot"></span><span>Code Walkthrough · ${escapeHtml(input.lane)}</span></div>
        <div class="headline">${escapeHtml(input.demoTitle)}</div>
      </div>
      <div class="step-meta">
        <div class="step-pills">${stepDots}</div>
        <div class="step-counter">${stepNumber} / ${input.totalSteps}</div>
      </div>
    </div>
    <div class="body">
      <div class="editor">
        <div class="editor-bar">
          <div class="traffic"><span class="r"></span><span class="y"></span><span class="g"></span></div>
          <div class="filepath">${escapeHtml(input.step.file)}</div>
          <div class="lines-badge">L${input.step.startLine}–L${input.step.endLine}</div>
        </div>
        <div class="code-pane">${codeRows}</div>
      </div>
      <div class="sidebar">
        <div class="card">
          <div class="card-label">What This Code Does</div>
          ${input.step.badge ? `<span class="badge-pill">${escapeHtml(input.step.badge)}</span>` : ""}
          <div class="card-title">${escapeHtml(input.step.title)}</div>
          <div class="card-body">${escapeHtml(input.step.what)}</div>
        </div>
        <div class="card why">
          <div class="card-label">Why It Is Designed This Way</div>
          <div class="card-body">${escapeHtml(input.step.why)}</div>
        </div>
      </div>
    </div>
    <div class="caption-bar">${escapeHtml(input.captionText)}</div>
    <div class="progress"><div class="progress-fill"></div></div>
  </div>
</body>
</html>`
}

/**
 * Loads `walkthrough.json` and extracts `codeHighlights` for `manifest.json`.
 *
 * @since 1.0.0
 */
export const loadWalkthroughSpec = (
  demoDir: string,
  entry: string
): { readonly spec: CodeWalkthroughSpec; readonly codeHighlights: ReadonlyArray<CodeHighlight> } => {
  const absPath = resolve(demoDir, entry)
  const spec = parseWalkthroughSpec(JSON.parse(readFileSync(absPath, "utf8")), entry)
  const codeHighlights: Array<CodeHighlight> = spec.steps.map((step) => ({
    file: step.file,
    startLine: step.startLine,
    endLine: step.endLine,
    title: step.title
  }))
  return { spec, codeHighlights }
}

/**
 * Renders a 1080p syntax-highlighted code-walkthrough video synchronized to
 * the resolved narration timeline.
 *
 * @since 1.0.0
 */
export const recordCodeWalkthroughAdapter = async (
  ctx: AdapterContext,
  timeline: ReadonlyArray<ResolvedNarrationCue>
): Promise<AdapterCaptureResult & { readonly codeHighlights: ReadonlyArray<CodeHighlight> }> => {
  const { spec, codeHighlights } = loadWalkthroughSpec(ctx.demoDir, ctx.demo.entry)
  const slidesDir = join(ctx.workDir, "walkthrough-slides")
  mkdirSync(slidesDir, { recursive: true })

  const cueById = new Map(timeline.map((cue) => [cue.id, cue]))
  const { chromium } = await import("playwright")
  const browser = await chromium.launch()
  const renderedSlides: Array<{ readonly pngPath: string; readonly durationSeconds: number }> = []

  try {
    const page = await browser.newPage({ viewport: { width: 1920, height: 1080 } })
    for (let i = 0; i < spec.steps.length; i++) {
      const step = spec.steps[i]
      const absSource = resolve(ctx.repoRoot, step.file)
      const sourceText = readFileSync(absSource, "utf8")
      const lines = sliceCodeLines(sourceText, step.startLine, step.endLine, step.contextLines ?? 4)
      const matchedCue = (step.cueId ? cueById.get(step.cueId) : undefined) ?? timeline[i]
      const nextCue = timeline[i + 1]
      const durationSeconds = matchedCue
        ? nextCue
          ? Math.max(matchedCue.durationSeconds + 0.35, nextCue.startSeconds - matchedCue.startSeconds)
          : matchedCue.durationSeconds + 0.8
        : 4.0

      const html = renderWalkthroughSlideHtml({
        demoTitle: ctx.demo.title,
        lane: ctx.demo.lane,
        stepIndex: i,
        totalSteps: spec.steps.length,
        step,
        lines,
        captionText: matchedCue?.text ?? step.what
      })
      const pngPath = join(slidesDir, `slide-${String(i).padStart(2, "0")}.png`)
      await page.setContent(html)
      await page.screenshot({ path: pngPath })
      renderedSlides.push({ pngPath, durationSeconds })
    }
  } finally {
    await browser.close()
  }

  // Stitch PNG slides into a 1920x1080 30fps H.264 video matching exact cue durations.
  const concatLines: Array<string> = []
  for (const slide of renderedSlides) {
    concatLines.push(`file '${slide.pngPath.replaceAll("'", "'\\''")}'`)
    concatLines.push(`duration ${slide.durationSeconds.toFixed(3)}`)
  }
  const lastSlide = renderedSlides.at(-1)!
  concatLines.push(`file '${lastSlide.pngPath.replaceAll("'", "'\\''")}'`)
  const concatListPath = join(slidesDir, "slides.txt")
  writeFileSync(concatListPath, `${concatLines.join("\n")}\n`, "utf8")

  const rawVideoPath = join(ctx.workDir, `${ctx.demo.id}-walkthrough-raw.mp4`)
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      concatListPath,
      "-vf",
      "fps=30,scale=1920:1080:flags=lanczos",
      "-c:v",
      "libx264",
      "-preset",
      "fast",
      "-crf",
      "18",
      "-pix_fmt",
      "yuv420p",
      rawVideoPath
    ],
    { stdio: "inherit" }
  )

  return { rawVideoPath, alreadyFramed: true, codeHighlights }
}
