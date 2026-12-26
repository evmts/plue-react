/**
 * Twelve fixed three-agent sessions. All names, paths and questions are made up.
 *
 * This file is the truth the answer key is read from. The receipt fold never
 * sees it, so a fold bug cannot agree with itself.
 */
export interface Bundle {
  readonly files: ReadonlyArray<string>
  /** false: the journal holds the captured bundle but no copy-back record. */
  readonly saved: boolean
}
export interface Agent {
  readonly name: string
  /** Who handed control over; the lead unless named. */
  readonly from?: string
  readonly folder: string
  /** One entry per attempt. */
  readonly work: ReadonlyArray<Bundle>
  readonly asks?: string
  readonly ends: "completed" | "failed" | "suspended" | "running"
}
export interface Spec {
  readonly id: string
  /** Which handoff the questions are about. */
  readonly target: 1 | 2 | 3
  readonly agents: readonly [Agent, Agent, Agent]
  /** Seconds between one agent taking control and the next. */
  readonly gap: number
}

const ok = (...files: Array<string>): Bundle => ({ files, saved: true })
const lost = (...files: Array<string>): Bundle => ({ files, saved: false })

export const specs: ReadonlyArray<Spec> = [
  { id: "t01", target: 1, gap: 40, agents: [
    { name: "planner", folder: "docs", work: [ok("plan.md")], ends: "completed" },
    { name: "builder", folder: "src/retry", work: [ok("policy.ts", "index.ts")], ends: "completed" },
    { name: "reviewer", folder: "reviews", work: [ok("retry.md")], asks: "Ship the retry change?", ends: "suspended" }
  ] },
  { id: "t02", target: 2, gap: 25, agents: [
    { name: "scout", folder: "notes", work: [ok("callers.md")], ends: "completed" },
    { name: "editor", folder: "src/auth", work: [lost("session.ts"), ok("session.ts", "token.ts")], ends: "completed" },
    { name: "tester", folder: "test/auth", work: [ok("session.test.ts")], ends: "completed" }
  ] },
  { id: "t03", target: 3, gap: 55, agents: [
    { name: "schema", folder: "db/schema", work: [ok("orders.sql")], ends: "completed" },
    { name: "migrator", folder: "db/migrations", work: [ok("0042_orders.sql")], ends: "completed" },
    { name: "verifier", folder: "db/checks", work: [lost("orders.check.sql")], ends: "running" }
  ] },
  { id: "t04", target: 1, gap: 12, agents: [
    { name: "parser", folder: "src/csv", work: [ok("reader.ts"), lost("writer.ts")], ends: "failed" },
    { name: "fixer", folder: "src/quotes", work: [ok("escape.ts")], ends: "completed" },
    { name: "tester", folder: "test/csv", work: [ok("reader.test.ts")], ends: "completed" }
  ] },
  { id: "t05", target: 2, gap: 33, agents: [
    { name: "designer", folder: "ui/tokens", work: [ok("color.css")], ends: "completed" },
    { name: "stylist", from: "designer", folder: "ui/buttons", work: [ok("button.css")], ends: "completed" },
    { name: "auditor", folder: "ui/reports", work: [ok("contrast.md")], asks: "Accept the new contrast?", ends: "suspended" }
  ] },
  { id: "t06", target: 3, gap: 18, agents: [
    { name: "profiler", folder: "bench", work: [ok("before.json")], ends: "completed" },
    { name: "tuner", folder: "src/cache", work: [lost("lru.ts"), lost("lru.ts"), ok("lru.ts")], ends: "completed" },
    { name: "recorder", folder: "bench/after", work: [ok("after.json", "summary.md")], ends: "completed" }
  ] },
  { id: "t07", target: 1, gap: 47, agents: [
    { name: "importer", folder: "data/raw", work: [lost("cities.csv")], ends: "failed" },
    { name: "cleaner", folder: "data/clean", work: [ok("cities.csv")], ends: "completed" },
    { name: "mapper", folder: "data/maps", work: [ok("regions.json")], ends: "completed" }
  ] },
  { id: "t08", target: 2, gap: 9, agents: [
    { name: "writer", folder: "guide", work: [ok("install.md")], ends: "running" },
    { name: "translator", from: "writer", folder: "guide/fr", work: [ok("install.md"), lost("upgrade.md")], asks: "Keep the English product names?", ends: "suspended" },
    { name: "checker", from: "writer", folder: "guide/links", work: [ok("broken.txt")], ends: "completed" }
  ] },
  { id: "t09", target: 3, gap: 62, agents: [
    { name: "triager", folder: "issues", work: [ok("labels.json")], ends: "completed" },
    { name: "reproducer", folder: "repro", work: [ok("case.ts")], ends: "running" },
    { name: "fixer", from: "reproducer", folder: "src/clock", work: [ok("drift.ts")], asks: "Release the clock fix?", ends: "suspended" }
  ] },
  { id: "t10", target: 1, gap: 21, agents: [
    { name: "linter", folder: "config", work: [ok("rules.json", "ignore.txt")], ends: "completed" },
    { name: "formatter", folder: "config/format", work: [ok("style.json")], ends: "completed" },
    { name: "reviewer", folder: "reviews", work: [lost("lint.md")], ends: "running" }
  ] },
  { id: "t11", target: 2, gap: 36, agents: [
    { name: "analyst", folder: "reports", work: [ok("usage.md")], ends: "completed" },
    { name: "modeler", folder: "models", work: [lost("forecast.py")], asks: "Use weekly or monthly data?", ends: "suspended" },
    { name: "plotter", folder: "charts", work: [ok("usage.svg")], ends: "completed" }
  ] },
  { id: "t12", target: 3, gap: 15, agents: [
    { name: "router", folder: "src/routes", work: [ok("health.ts")], ends: "completed" },
    { name: "builder", folder: "src/routes/v2", work: [ok("health.ts")], ends: "completed" },
    { name: "documenter", folder: "docs/api", work: [lost("health.md"), ok("health.md")], ends: "completed" }
  ] }
]
