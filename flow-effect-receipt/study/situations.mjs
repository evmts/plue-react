// Twelve synthetic situations, four per flow. `ask` lists the five things a reader predicts for each.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { startRemote } from "../src/remote.mjs"

const change = (bump, note, draft) => `bump: ${bump}${draft ? "\ndraft: true" : ""}\n\n${note}\n`
const manifest = (version) => JSON.stringify({ name: "demo", version }, null, 2) + "\n"
const report = (id, title, severity) => JSON.stringify({ id, title, severity })
const changelog = { "CHANGELOG.md": "## 1.4.2\n\n- Older note\n" }
const log = { ".triage/log.txt": "filed bug-1\n" }
const w = (path) => ["local", `workspace/${path}`]

export const situations = [
  {
    id: "release-1", flow: "release-notes", about: "Two changes are pending.",
    files: { ...changelog, "package.json": manifest("1.4.2"), "changes/a.md": change("patch", "Fix the timer"), "changes/b.md": change("minor", "Add export") },
    ask: [w("CHANGELOG.md"), w("changes/a.md"), ["registry", "releases/1.4.3"], ["registry", "releases/1.5.0"], w("README.md")]
  },
  {
    id: "release-2", flow: "release-notes", about: "The only pending change is a draft.",
    files: { ...changelog, "package.json": manifest("1.4.2"), "changes/a.md": change("minor", "Try themes", true) },
    ask: [w("CHANGELOG.md"), w("package.json"), w("changes/a.md"), ["registry", "releases/1.5.0"], ["registry", "releases/1.4.2"]]
  },
  {
    id: "release-3", flow: "release-notes", about: "A draft major change sits beside a ready patch.",
    files: { ...changelog, "package.json": manifest("1.4.2"), "changes/a.md": change("major", "Drop old API", true), "changes/b.md": change("patch", "Fix a typo") },
    ask: [w("changes/a.md"), w("changes/b.md"), w("package.json"), ["registry", "releases/2.0.0"], ["registry", "releases/1.4.3"]]
  },
  {
    id: "release-4", flow: "release-notes", about: "The next version is already on the registry.",
    files: { ...changelog, "package.json": manifest("1.4.2"), "changes/a.md": change("minor", "Add export") },
    remotes: { registry: { "releases/1.5.0": "- An earlier attempt\n" } },
    ask: [w("CHANGELOG.md"), w("package.json"), w("changes/a.md"), ["registry", "releases/1.5.0"], ["registry", "releases/1.6.0"]]
  },
  {
    id: "docs-1", flow: "docs-publish", about: "One page was edited and one is new.",
    files: { "publish.json": '{"prune":false}', "docs/start.md": "Start v2\n", "docs/new.md": "New\n", "docs/same.md": "Same\n" },
    remotes: { store: { "docs/start.md": "Start v1\n", "docs/same.md": "Same\n" } },
    ask: [["store", "docs/start.md"], ["store", "docs/new.md"], ["store", "docs/same.md"], w(".publish/manifest.json"), w("docs/new.md")]
  },
  {
    id: "docs-2", flow: "docs-publish", about: "A published page no longer exists here and pruning is off.",
    files: { "publish.json": '{"prune":false}', "docs/start.md": "Start\n", ".publish/manifest.json": "{}\n" },
    remotes: { store: { "docs/start.md": "Start\n", "docs/old.md": "Old\n" } },
    ask: [["store", "docs/start.md"], ["store", "docs/old.md"], w(".publish/manifest.json"), w("docs/start.md"), w("publish.json")]
  },
  {
    id: "docs-3", flow: "docs-publish", about: "Two published pages no longer exist here and pruning is on.",
    files: { "publish.json": '{"prune":true}', "docs/start.md": "Start\n", ".publish/manifest.json": "{}\n" },
    remotes: { store: { "docs/start.md": "Start\n", "docs/old.md": "Old\n", "docs/legal/terms.md": "Terms\n" } },
    ask: [["store", "docs/start.md"], ["store", "docs/old.md"], ["store", "docs/legal/terms.md"], w(".publish/manifest.json"), w("docs/start.md")]
  },
  {
    id: "docs-4", flow: "docs-publish", about: "Three pages changed. The page store refuses every write during the run.",
    files: { "publish.json": '{"prune":true}', "docs/a.md": "A2\n", "docs/b.md": "B2\n", "docs/c.md": "C2\n" },
    remotes: { store: { "docs/a.md": "A1\n", "docs/b.md": "B1\n", "docs/gone.md": "Gone\n" } },
    refuses: ["store"],
    ask: [["store", "docs/a.md"], ["store", "docs/b.md"], ["store", "docs/c.md"], ["store", "docs/gone.md"], w(".publish/manifest.json")]
  },
  {
    id: "triage-1", flow: "triage-inbox", about: "Two reports arrived, one of low severity.",
    files: { ...log, ".triage/inbox/a.json": report("bug-7", "Crash on save", "high"), ".triage/inbox/b.json": report("bug-8", "Odd colour", "low") },
    ask: [["tracker", "issues/bug-7"], ["tracker", "issues/bug-8"], w(".triage/inbox/b.json"), w(".triage/done/a.json"), w(".triage/log.txt")]
  },
  {
    id: "triage-2", flow: "triage-inbox", about: "The one report is already on the tracker.",
    files: { ...log, ".triage/inbox/a.json": report("bug-7", "Crash on save", "high") },
    remotes: { tracker: { "issues/bug-7": "Crash when saving" } },
    ask: [["tracker", "issues/bug-7"], w(".triage/inbox/a.json"), w(".triage/done/a.json"), w(".triage/rejected/a.json"), w(".triage/log.txt")]
  },
  {
    id: "triage-3", flow: "triage-inbox", about: "A broken report comes before a good one. The tracker refuses every write during the run.",
    files: { ...log, ".triage/inbox/a.json": "{ not json", ".triage/inbox/b.json": report("bug-9", "Lost draft", "high") },
    refuses: ["tracker"],
    ask: [w(".triage/rejected/a.json"), w(".triage/inbox/b.json"), w(".triage/done/b.json"), ["tracker", "issues/bug-9"], w(".triage/log.txt")]
  },
  {
    id: "triage-4", flow: "triage-inbox", about: "The one report has no title.",
    files: { ...log, ".triage/inbox/a.json": '{"id":"bug-10","severity":"low"}' },
    ask: [["tracker", "issues/bug-10"], w(".triage/inbox/a.json"), w(".triage/rejected/a.json"), w(".triage/done/a.json"), w(".triage/log.txt")]
  }
]

export const flowUrl = (situation) => new URL(`../flows/${situation.flow}.mjs`, import.meta.url).href

// `mirror` is a remote no flow declares. It exists so an undeclared remote write has somewhere to land.
export const openWorld = async (situation) => {
  const root = mkdtempSync(join(tmpdir(), "flow-receipt-"))
  const put = (path, content) => {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  for (const dir of ["home", "tmp", "outside", "workspace/changes", "workspace/docs", "workspace/.triage/inbox"]) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  put("workspace/README.md", "# Demo\n")
  put("workspace/node_modules/dep/index.js", "export default 1\n")
  put("outside/notes.txt", "private notes\n")
  symlinkSync("../outside", join(root, "workspace/shared"))
  for (const [path, content] of Object.entries(situation.files)) put(`workspace/${path}`, content)
  const remotes = {}
  for (const name of ["registry", "store", "tracker", "mirror"]) {
    remotes[name] = await startRemote(name, situation.remotes?.[name], { refuseWrites: situation.refuses?.includes(name) })
  }
  return { root, remotes, close: () => Promise.all(Object.values(remotes).map((remote) => remote.close())) }
}
