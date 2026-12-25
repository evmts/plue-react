/**
 * Against the unmodified checkout in `SMITHERS_BASE`: what a plugin from
 * outside the app gets today, and whether the list written as data says what
 * the first-party Fleet says.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"
import { test } from "node:test"
import { base, load } from "../bench/base.ts"
import type { hostFacts as HostFacts } from "../bench/facts.ts"
import { now, random, runs, step } from "../bench/rows.ts"
import plugin from "../demo/fleet.plugin.json" with { type: "json" }
import { Engine } from "../src/engine.ts"
import { cells } from "../src/format.ts"
import { install, type LoadedView } from "../src/install.ts"
import type { RowSchema } from "../src/program.ts"

interface Loaded {
  readonly contributions: { readonly views: ReadonlyArray<LoadedView> }
  readonly refused: ReadonlyArray<{ readonly plugin: string; readonly reason: string }>
}
const { facts, load: open } = await load<{
  readonly facts: ReturnType<typeof HostFacts>
  readonly load: (candidates: ReadonlyArray<{ readonly tier: string; readonly manifest: unknown }>) => Promise<Loaded>
}>(`
  import { Load, Manifest } from "@smthrs/plugin"
  import { Effect } from "effect"
  import { hostFacts } from "./bench/facts.ts"
  export const facts = hostFacts(Manifest.PLUGIN_API)
  export const load = (candidates) => Effect.runPromise(Load.load(facts, candidates))
`)
const fleet = await import(pathToFileURL(`${base}/apps/mvp/plugins/fleet/src/model.ts`).href)
const { formatRelativeTime } = await import(
  pathToFileURL(`${base}/packages/smithers/ui/src/time/formatRelativeTime.ts`).href
)

const [view] = plugin.contributes.views
const withRender = (render: object) => ({
  ...plugin,
  contributes: { views: [{ ...view!, render }], keybindings: [] }
})
const outside = (manifest: unknown) => open([{ tier: "repository", manifest }])
const schema = facts.queries.get("core/agent-runs") as unknown as RowSchema

test("today: a plugin from outside may not bring a component", async () => {
  const { contributions, refused } = await outside(withRender({ kind: "component", export: "Fleet" }))
  assert.equal(contributions.views.length, 0)
  assert.equal(refused[0]!.reason, "unsupported_point")
})

test("today: blocks load whatever they hold, views and apps load too, and the app draws none of them", async () => {
  const garbage = { kind: "blocks", blocks: [{ type: "list", query: "nothing", columns: [{ text: "{titel}" }] }, 7] }
  const modules = ["view", "app"].map((kind) => ({ kind, module: `${kind}.tsx` }))
  for (const render of [garbage, view!.render, ...modules]) {
    const { contributions, refused } = await outside(withRender(render))
    assert.deepEqual(refused, [])
    assert.equal(contributions.views.length, 1)
  }
  // The app's one place that draws a view: anything but a component is nothing.
  const source = readFileSync(`${base}/apps/mvp/src/screens/plugin/PluginView.tsx`, "utf8")
  assert.match(source, /view\.render\.kind !== "component"/)
})

test("the same manifest installs, and its garbage twin is refused with paths", async () => {
  const good = await outside(plugin)
  assert.deepEqual(good.refused, [])
  const { installed, refused } = install(good.contributions.views, facts.queries)
  assert.deepEqual(refused, [])
  assert.equal(installed[0]!.view.id, "acme-fleet/runs")

  const typo = structuredClone(plugin)
  typo.contributes.views[0]!.render.blocks[0]!.search[0] = "titel"
  const bad = install((await outside(typo)).contributions.views, facts.queries)
  assert.deepEqual(bad.installed, [])
  assert.deepEqual(bad.refused, [
    {
      plugin: "acme-fleet",
      reason: "invalid",
      problems: [
        {
          path: "contributes.views[0].render.blocks[0].search[0]",
          detail: "the rows have no titel; did you mean title?"
        }
      ]
    }
  ])
})

test("the tables of two more first-party views fit their own queries' schemas", () => {
  const sessions = {
    type: "list",
    query: "core/fleet-sessions",
    label: "Active sessions",
    key: "sessionKey",
    empty: "No sessions",
    times: ["startedAt", "lastActivityAt", "endedAt"],
    words: { status: { working: { word: "Working", tone: "run" }, stalled: { word: "Stalled", tone: "bad" } } },
    search: ["project", "summary", "title", "model"],
    filters: [
      { field: "project", label: "Project" },
      { field: "nodeId", label: "Host" }
    ],
    sort: [
      { by: "status", first: ["stalled", "waiting", "working"] },
      { by: "lastActivityAt", dir: "desc" }
    ],
    columns: [
      { label: "Project", text: ["{project} · {lane}", "{project}"] },
      { label: "Summary", text: ["{summary}", "{title}"] },
      { label: "Harness", text: ["{harness} · {model}", "{harness}"] },
      { label: "Activity", text: "{lastActivityAt|ago}", sort: "lastActivityAt" },
      { label: "State", text: "{status|word}", tone: "status" }
    ]
  }
  const reports = {
    type: "list",
    query: "core/bug-reports",
    label: "Bug reports",
    key: "id",
    empty: "No bug reports",
    times: ["createdAt"],
    search: ["what", "reporterLogin", "route"],
    sort: [{ by: "createdAt", dir: "desc" }],
    columns: [
      { label: "What", text: "{what}" },
      { label: "Who", text: ["@{reporterLogin}", "@someone"] },
      { label: "Page", text: ["{route}", "unknown page"] },
      { label: "Sent", text: "{createdAt|ago}" }
    ]
  }
  const views = [sessions, reports].map((program, index) => ({
    id: `acme/${index}`,
    plugin: "acme",
    title: program.label,
    tier: "repository",
    reads: [program.query],
    render: { kind: "blocks", blocks: [program] }
  }))
  const { installed, refused } = install(views, facts.queries)
  assert.deepEqual(refused, [])
  const at = new Date(now - 180_000).toISOString()
  const rows = [
    {
      sessionKey: "s",
      nodeId: "n",
      harness: "x",
      model: null,
      project: "web",
      lane: "a",
      summary: null,
      title: "T",
      lastActivityAt: at,
      status: "stalled"
    },
    { id: "b", what: "It broke", reporterLogin: null, route: "/queue", createdAt: at }
  ]
  const texts = installed.map(({ program, schema: rowSchema }, index) => {
    const engine = new Engine(program, rowSchema)
    engine.set([rows[index]!])
    const [line] = engine.read(0, 1)
    return cells(program).map((cell) => line!.kind === "row" && cell.text(line!.row, now))
  })
  assert.deepEqual(texts, [
    ["web · a", "T", "x", "3m ago", "Stalled"],
    ["It broke", "@someone", "/queue", "3m ago"]
  ])
})

test("every row, cell and count is what the first-party Fleet shows, over 2,000 runs and 25 changes", () => {
  const program = install([{ ...view!, plugin: "acme-fleet", tier: "repository" }], facts.queries).installed[0]!.program
  const columns = cells(program)
  const engine = new Engine(program, schema)
  const next = random(12)
  let rows = runs(2000)
  let cellsCompared = 0
  for (let turn = 0; turn <= 25; turn++) {
    engine.set(rows)
    const mine = engine.read(0, engine.length).map((line) => {
      if (line.kind !== "row") throw new Error("no groups were asked for")
      return columns.map((column) => column.text(line.row, now))
    })
    const tones = engine.read(0, engine.length).map((line) => line.kind === "row" && columns[7]!.tone!(line.row))
    const original = fleet.runsOf(rows, now)
    const theirs = original.map((row: Record<string, string | null> & { lastEventMs: number | null }) => [
      row["label"],
      row["agent"],
      row["runner"] ?? "-",
      row["account"] ?? "-",
      row["duration"],
      row.lastEventMs === null ? "-" : formatRelativeTime(row.lastEventMs, now),
      row["usage"],
      row["reason"] === null ? row["word"] : `${row["word"]} · ${row["reason"]}`
    ])
    // A run put back in the queue after a claim is the one known difference; see the README.
    for (const [index, { key }] of original.entries()) {
      const row = rows.find((run) => run.key === key)!
      if (row.state === "queued" && row.claimedAt !== null) theirs[index]![4] = mine[index]![4]
    }
    assert.deepEqual(mine, theirs)
    assert.deepEqual(
      tones,
      original.map(({ tone }: { tone: string }) => tone)
    )
    const summary = fleet.summaryOf(rows, [], now)
    assert.deepEqual(engine.counts(), [summary.working, summary.waiting, summary.stalled])
    cellsCompared += mine.length * columns.length
    rows = step(rows, 40, next)
  }
  assert.ok(cellsCompared > 300_000)
})
