// Editor definitions for the test and release quality workflows in live/.
const flaky = { test: "checkout retries a declined card", environment: "linux-chromium", revision: "a17c8f2" }
/**
 * @param {string} revision
 * @param {string[]} pixels
 */
const image = (revision, pixels) => ({ revision, width: 4, height: 2, rgba: pixels.join("") })
const [paper, blue, navy] = ["ffffffff", "2563ebff", "1e3a8aff"]
/**
 * @param {string} slice
 * @param {"canary" | "control"} role
 * @param {number} requests
 * @param {number} errors
 * @param {number} p95Ms
 */
const canary = (slice, role, requests, errors, p95Ms) =>
  ({ slice, role, revision: role === "canary" ? "a17c8f2" : "92d0e88", window: "2026-12-23T10:00Z/PT30M", requests, errors, p95Ms })

export const quality = [
  {
    id: "flake-quarantine", name: "Flaky test quarantine", label: "Test runs and quarantine requests (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      asOf: "2026-12-23", maxDays: 14,
      runs: [
        { runId: "ci-101", ...flaky, result: "passed" },
        { runId: "ci-102", ...flaky, result: "failed" },
        { runId: "ci-103", ...flaky, result: "passed" },
        { runId: "ci-104", ...flaky, test: "search returns results", result: "failed" }
      ],
      requests: [
        { ...flaky, owner: "Payments", expires: "2026-12-30" },
        { ...flaky, test: "search returns results", owner: "Search", expires: "2026-12-30" }
      ]
    }),
    description: "Propose a time-limited quarantine for one exact test that both passed and failed on the same revision and environment.",
    steps: [
      ["Match the runs", "Group results by exact test, environment and revision. Reject duplicate run IDs."],
      ["Check each request", "Require a pass, a failure, an owner and an expiry within the limit. Reject patterns."],
      ["Quarantine proposal", "Show each proposed or rejected request with its evidence for a person to review."]
    ]
  },
  {
    id: "canary-health", name: "Canary health gate", label: "Canary and control metrics (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      canaryRevision: "a17c8f2", controlRevision: "92d0e88", window: "2026-12-23T10:00Z/PT30M",
      slices: ["us", "eu"], minRequests: 1000,
      budgets: { maxErrorBps: 100, maxErrorIncreaseBps: 20, maxP95Ms: 400, maxP95IncreasePercent: 10 },
      metrics: [
        canary("us", "canary", 5000, 15, 212), canary("us", "control", 95000, 270, 205),
        canary("eu", "canary", 4000, 30, 290), canary("eu", "control", 76000, 230, 240)
      ]
    }),
    description: "Compare a canary with its control in every slice against error and latency budgets. Missing or mismatched metrics block.",
    steps: [
      ["Verify the evidence", "Require one canary and one control record per slice with the right revision, window and sample size."],
      ["Compare the budgets", "Check error rate and p95 latency against fixed limits and against the control."],
      ["Health decision", "Show healthy or blocked with the reason for each slice. Deploy nothing."]
    ]
  },
  {
    id: "visual-regressions", name: "Visual regression check", label: "Baseline and candidate pixels (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      baselineRevision: "92d0e88", candidateRevision: "a17c8f2", channelTolerance: 2, maxChangedBps: 100,
      screens: [
        { name: "Pay button", baseline: image("92d0e88", [paper, blue, blue, paper, paper, blue, blue, paper]),
          candidate: image("a17c8f2", [paper, blue, navy, paper, paper, blue, navy, paper]) },
        { name: "Logo", baseline: image("92d0e88", [navy, navy, paper, paper, navy, navy, paper, paper]),
          candidate: image("a17c8f2", [navy, navy, paper, paper, navy, navy, paper, paper]) }
      ]
    }),
    description: "Compare small RGBA screenshot crops pixel by pixel. Measure how much changed and where, and never update a baseline.",
    steps: [
      ["Check the images", "Require matching names, revisions, dimensions and complete pixel data."],
      ["Measure the drift", "Count pixels beyond the channel tolerance and find the area they cover."],
      ["Visual report", "Show the changed share and location for each screen. Leave acceptance to a person."]
    ]
  },
  {
    id: "flake-repair", name: "Flaky test repair validation", label: "Repaired test and repeated runs (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      test: flaky.test, environment: flaky.environment, flakyRevision: "a17c8f2", candidateRevision: "c40be91", minRuns: 10,
      runs: Array.from({ length: 10 }, (_, index) => ({
        runId: "run-" + (index + 1), session: "job-" + (index + 1), attempt: 1, ...flaky, revision: "c40be91", result: "passed"
      }))
    }),
    description: "Check that a repaired test passed enough independent runs on the candidate revision, with no failures, skips or retries.",
    steps: [
      ["Verify the runs", "Require the exact test, environment and candidate revision with unique run IDs and sessions."],
      ["Count clean passes", "Reject any failure, skip, cancellation or retry, then compare passes with the minimum."],
      ["Repair evidence", "Show whether the evidence is complete and how rare a flake it could still miss."]
    ]
  },
  {
    id: "localized-screenshots", name: "Localized app screenshots", label: "App screen and translations (JSON)", maxLength: 7000,
    sample: JSON.stringify({
      app: "Folio", device: "iphone", colors: { background: "#1f3d36", accent: "#f2b84b" }, locales: ["en-US", "de-DE", "ja-JP"],
      translations: [
        { locale: "en-US", headline: "Every idea in one inbox", caption: "Notes, voice memos and links, sorted for you.",
          screen: { title: "Today", action: "New note", rows: [
            { label: "Trip to Lisbon", detail: "3 notes" }, { label: "Voice memo", detail: "Sorted under Work" }, { label: "Reading list", detail: "12 links" }] } },
        { locale: "de-DE", headline: "Alle Ideen an einem Ort", caption: "Notizen, Memos und Links, für dich sortiert.",
          screen: { title: "Heute", action: "Neue Notiz", rows: [
            { label: "Reise nach Lissabon", detail: "3 Notizen" }, { label: "Sprachmemo", detail: "Unter Arbeit abgelegt" }, { label: "Leseliste", detail: "12 Links" }] } },
        { locale: "ja-JP", headline: "アイデアをひとつの場所に", caption: "メモも音声もリンクも、自動で整理。",
          screen: { title: "今日", action: "新しいメモ", rows: [
            { label: "リスボン旅行", detail: "メモ3件" }, { label: "ボイスメモ", detail: "仕事に保存しました" }, { label: "読書リスト", detail: "リンク12件" }] } }
      ]
    }),
    description: "Draw a store-size SVG screenshot for each requested locale from your captions and app screen text.",
    steps: [
      ["Check the translations", "Require one complete, plain-text translation for every requested locale."],
      ["Draw each screen", "Lay out the caption and app screen in the reading direction. Reject text that does not fit."],
      ["Screenshot files", "Return one named, self-contained SVG per locale, or none if any locale fails."]
    ]
  }
]
