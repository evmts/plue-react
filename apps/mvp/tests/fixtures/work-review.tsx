import { SmithersUiStyles } from "@smthrs/ui"
import { createCollection, createLiveQueryCollection, localOnlyCollectionOptions } from "@tanstack/react-db"
import { createMemoryHistory, createRootRoute, createRoute, createRouter, RouterProvider } from "@tanstack/react-router"
import { createRoot } from "react-dom/client"
import { AppProviders, type AppViews } from "../../src/AppProviders"
import { PullScreen } from "../../src/screens/pulls/PullScreen"
import { PullsScreen } from "../../src/screens/pulls/PullsScreen"
import { StackScreen } from "../../src/screens/stack/StackScreen"
import { TodoScreen } from "../../src/screens/stack/TodoScreen"
import { WorkbenchScreen } from "../../src/screens/workbench/WorkbenchScreen"
import { parseWorkbenchSearch } from "../../src/features/workbench/layout"
import "../../src/screens/root/root.css"

// The real work and review screens over stored rows, for layout only: every query is a collection in memory, every
// action records its name in `window.actions`, and nothing is requested. `?path=` names the page, `?state=` its data.
const params = new URL(location.href).searchParams
const path = params.get("path") ?? "/acme/widgets/stack"
const state = params.get("state") ?? "filled"
document.documentElement.setAttribute("data-theme", params.get("theme") ?? "light")

type Row = { readonly [key: string]: unknown }
let count = 0
const many = (rows: ReadonlyArray<Row>) =>
  createCollection(localOnlyCollectionOptions({ id: `rows-${count++}`, getKey: (row: Row) => String(row["id"] ?? row["number"]), initialData: [...rows] }))
const one = (row?: Row) => {
  const rows = many(row === undefined ? [] : [{ id: "one", ...row }])
  return createLiveQueryCollection({ startSync: true, query: (q) => q.from({ row: rows }).findOne() })
}
const recorded: Array<string> = []
Object.assign(window, { actions: recorded })
/** A layer: the queries given, empty ones for the rest, and actions that only record their names. */
const layer = (queries: Readonly<Record<string, unknown>> = {}, actions: Readonly<Record<string, unknown>> = {}) => {
  const rest = new Map<string, unknown>()
  return {
    queries: new Proxy(queries, {
      get: (target, name: string) => target[name] ?? rest.get(name) ?? (rest.set(name, many([])), rest.get(name)),
    }),
    actions: new Proxy(actions, {
      get: (target, name: string) => target[name] ?? (() => void recorded.push(name)),
    }),
  }
}

const id = "github/acme/widgets"
const LONG = "Reject-a-stale-checkpoint_before_replaying_the_journal_so_a_resumed_run_never_repeats_a_side_effect when the host restarts between two steps"
const at = "2026-12-20 10:00:00+00"
const todo = (number: number, title: string, over: Row = {}) => ({
  id: `todo-${number}`, repoId: id, number, title, state: "working", step: "implement", position: number, revision: 1, attempt: 1,
  branch: `smithers/t${number}-reject-a-stale-checkpoint-before-replaying-84a0f279`, prNumber: null, failure: null, note: null,
  createdLogin: "octocat", createdAt: at, updatedAt: at, settledAt: null, issueNumber: null, runId: `todo:${number}`, after: null, waiting: null, ...over,
})
const filled = state === "filled"
const todos = filled
  ? [
    todo(12, LONG), todo(13, "Name the lane a TODO waits for", { state: "queued", step: null, runId: null }),
    todo(14, "Show why a merge was refused", { state: "in_review", step: "await", prNumber: 40, issueNumber: 7 }),
    todo(15, "Retry a refused publish", { state: "failed", step: "publish", failure: "publish_refused" }),
  ]
  : []
const access = state === "sign_in" ? "sign_in" : state === "forbidden" ? "forbidden" : state === "loading" ? "syncing" : "allowed"
const change = { repo: "acme/widgets", repoId: id, op: "commit", title: LONG, prompt: "Fence it.", acceptance: [], number: 0, queuedAt: 1, status: "not_sent", reason: "stack_full", taken: null }
const draft = { id: "draft-1", repo: "acme/widgets", repoId: id, title: LONG, prompt: "Fence the replay with the checkpoint's own revision.", acceptance: ["A stale checkpoint is refused.", "A resumed run repeats nothing."], answerId: null, createdAt: 1 }
const repository = one({ view: { repoId: id, owner: "acme", name: "widgets", signedIn: true, answered: true }, repository: { status: "ready", defaultBranch: "main" } })
const session = { status: "signed_in", role: "maintainer", login: "octocat" }

const issues = [7, 8, 9].map((number) => ({ id: `issue-${number}`, number, title: number === 8 ? LONG : `Issue ${number}`, state: "open", author: "octocat", comments: 0, updatedAt: at }))
const synced = one(state === "loading" ? undefined : { syncedAt: at })
const pull = {
  number: 40, title: LONG, body: "Fences the replay.\n\n```ts\nconst checkpoint = yield* Journal.latest(run, { after: revision, before: Number.MAX_SAFE_INTEGER, includeSettled: false })\n```",
  state: "open", author: "octocat", createdAt: "2026-12-20T10:00:00Z", synced: 1, headRef: "smithers/t14-reject-a-stale-checkpoint-before-replaying-84a0f279", headSha: "b".repeat(40),
  baseRef: "main", baseSha: "a".repeat(40), defaultBranch: "main", draft: false, merged: false, mergedBy: "", mergeSha: "", mergeableState: "clean", additions: 4, deletions: 1, changedFiles: 2, commitCount: 2,
}
const patch = `@@ -1,2 +1,44 @@\n import { Effect } from "effect"\n-const old = 1\n+const checkpoint = yield* Journal.latest(run, { after: revision, before: Number.MAX_SAFE_INTEGER, includeSettled: false })\n${Array.from({ length: 42 }, (_, line) => `+export const step${line} = ${line}`).join("\n")}`
const file = (filename: string) => ({ filename, status: "modified", additions: 4, deletions: 1, patch })
const files = ["packages/smithers/flows/platform-cloudflare/src/journal/CheckpointReplayFenceForResumedRuns.ts", "src/b.ts"].map(file)
const plan = [
  { id: "p1", title: "Durable replay", milestone: "M1-core", status: "in_progress", depth: 0, sources: ["https://example.com/docs/architecture/durable-replay-and-checkpoints-for-resumed-runs"], assumptions: [{ id: "a1", text: "The journal orders every write before the checkpoint that names it is visible to a resumed run.", verified: true }] },
  { id: "p2", title: LONG, milestone: "M1-core", status: "blocked_on_will", depth: 1, sources: [], assumptions: [] },
  { id: "p3", title: "Report the refusal", milestone: "M2-review", status: "done", depth: 2, sources: ["docs/replay.md"], assumptions: [] },
]

const queued = many([])
const summaries = many(issues)
const stack = { todos: many(todos), requests: many(todos.map((row) => ({ id: row.id, todoId: row.id, revision: 1, repoId: id, prompt: "Fence the replay.", acceptance: ["A stale checkpoint is refused."], byLogin: "octocat", createdAt: at }))) }
const views = {
  ...Object.fromEntries(["theme", "commands", "views", "web", "status", "branch", "terminal", "transcript", "runs", "flows", "home", "spend", "attention", "codeIntel", "files", "secrets", "docs", "domains", "personalModel", "firstRun", "mcp"].map((name) => [name, layer()])),
  chat: layer({ of: () => ({ queued }) }),
  plugins: { ...layer(), contributions: { slots: [] } },
  auth: layer({ session: one(session), confirmed: one(session) }),
  repo: layer({ view: repository, roles: many([{ id, role: "maintainer", own: true }]) }),
  issues: layer({ synced, access: one({ status: access, installed: state !== "loading" }), unsynced: one(), summariesOf: () => summaries }),
  todos: layer({
    view: one({ repoId: id, owner: "acme", name: "widgets", number: null, committing: [] }),
    access: many([{ id, status: access }]),
    drafts: many(filled ? [draft] : []),
    requested: many(filled ? [{ ...change, id: "change-1" }] : []),
    stack: () => stack,
  }),
  pulls: layer({
    list: many(filled ? [40, 41, 42].map((number) => ({ id: `pull-${number}`, number, title: number === 40 ? LONG : `Pull ${number}`, state: "open", author: "octocat", comments: number - 40, updatedAt: at, draft: number === 41, merged: false, headRef: "b" })) : []),
    pull: one(state === "loading" || state === "missing" ? undefined : pull),
    view: one({ pullStatus: access, installed: state !== "loading", pullAbsent: state === "missing", mergeStatus: "", mergeFailure: "", mergeRefused: null, merging: false, reviewing: false, reviewNotice: null }),
    commits: many(filled ? [{ id: "c1", sha: "c".repeat(40), headline: LONG, author: "octocat" }, { id: "c2", sha: "d".repeat(40), headline: "Name the refusal", author: "a-contributor-with-a-long-login" }] : []),
    checks: many(filled ? [{ id: "r1", flow: "review", status: "failed", createdAt: at, updatedAt: at }, { id: "r2", flow: "ci/test-the-whole-workspace-and-every-example", status: "done", createdAt: at, updatedAt: at }] : []),
    reviews: many(filled ? [{ id: "v1", author: "smithers", state: "COMMENTED", body: "Two findings.", submittedAt: "2026-12-20T11:00:00Z" }] : []),
    files: many(state === "loading_files" ? [] : [{ id: `${id}@${"a".repeat(40)}...${"b".repeat(40)}`, status: state === "failed_files" ? "failed" : "ready", files: filled ? files : [] }]),
  }),
  workbench: layer({
    plan: one({ repoSlug: "acme/widgets", status: state === "failed" ? "failed" : "ready", nodes: filled ? plan : [], totalFrames: 6, error: state === "failed" ? "timeout" : null }),
    waitlist: one({ repoUrl: "https://github.com/acme/widgets", workflowNote: "", status: "idle", position: null, errorMessage: null }),
  }, { restoreConversation: (_: string, search: Record<string, unknown>, role: "maintainer") => ({ layout: parseWorkbenchSearch(search, role) }) }),
}

const root = createRootRoute()
const page = (path: string, component: () => React.ReactNode, parsed = false) =>
  createRoute({ getParentRoute: () => root, path, component, ...(parsed ? { params: { parse: (raw: Record<string, string>) => ({ ...raw, number: Number(raw["number"]) }), stringify: (raw: Record<string, unknown>) => ({ ...raw, number: String(raw["number"]) }) } } : {}) } as never)
const router = createRouter({
  routeTree: root.addChildren([
    page("/$owner/$repo/workbench", WorkbenchScreen),
    page("/$owner/$repo/stack", StackScreen),
    page("/$owner/$repo/stack/$number", TodoScreen, true),
    page("/$owner/$repo/pulls", PullsScreen),
    page("/$owner/$repo/pull/$number", () => <PullScreen tab="conversation" />, true),
    ...(["commits", "checks", "files"] as const).map((tab) => page(`/$owner/$repo/pull/$number/${tab}`, () => <PullScreen tab={tab} />, true)),
  ]),
  history: createMemoryHistory({ initialEntries: [path] }),
})
createRoot(document.getElementById("app")!).render(
  <AppProviders views={views as unknown as AppViews}>
    <SmithersUiStyles withTheme />
    <RouterProvider router={router} />
  </AppProviders>,
)
