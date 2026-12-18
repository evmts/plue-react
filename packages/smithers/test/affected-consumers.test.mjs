// Which web tests consume a changed data file. The layout and the two change
// lists mirror pingdotgg/t3code at merges 57448 and 57460, where a mobile
// translation file used to select all 376 web test files.
import { test } from "node:test"
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { affectedFiles, syntax, workspace } from "../bin/affected/workspace.mjs"

const locales = ["de", "en", "es", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"]
const translations = app => locales.map(locale => "apps/" + app + "/src/i18n/translations/" + locale + ".json")
const merges = {
  57448: [...translations("mobile"), "apps/server/src/mcp/OrchestratorMcpService.activity.test.ts",
    "apps/server/src/mcp/OrchestratorMcpService.ts", "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts",
    "apps/server/src/scheduledTasks/webhookUrlToken.ts", "apps/server/testkit/fixtures/muse_permission/output.ts",
    "apps/server/testkit/fixtures/tool_call_workspace_never/claude_output.ts",
    "apps/web/src/components/chat/MessagesTimeline.logic.ts", ...translations("web"),
    "packages/client-runtime/src/work-log/presentation.ts", "packages/client-runtime/src/work-log/threadFeed.ts",
    "packages/contracts/src/orchestrationV2.ts", "packages/contracts/src/orchestratorMcp.ts",
    "packages/provider-acp/src/server/adapter.ts", "packages/provider-muse/src/server/adapter.test.ts",
    "packages/provider-muse/src/server/adapter.ts", "packages/provider-muse/src/server/itemPresentation.ts",
    "packages/provider-opencode/src/server/toolItems.ts", "packages/provider-pi/src/server/adapter.ts",
    "packages/shared/src/toolActivity.ts"],
  57460: [...translations("mobile"), "apps/server/src/mcp/OrchestratorMcpService.ts",
    "apps/server/src/orchestration-v2/Adapters/AcpAdapter.test.ts", "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.test.ts",
    "apps/server/src/orchestration-v2/Adapters/ClaudeAdapter.ts", "apps/web/src/components/chat/MessagesTimeline.logic.ts",
    "apps/web/src/components/chat/turnDetailAnnouncement.ts", ...translations("web"),
    "packages/client-runtime/src/work-log/presentation.ts", "packages/client-runtime/src/work-log/threadFeed.ts",
    "packages/contracts/src/orchestrationV2.ts", "packages/contracts/src/orchestratorMcp.ts",
    "packages/provider-acp/src/server/adapter.ts", "packages/provider-cursor/src/server/adapter.ts",
    "packages/provider-opencode/src/server/toolItems.test.ts", "packages/provider-opencode/src/server/toolItems.ts",
    "packages/provider-pi/src/server/adapter.ts", "packages/shared/src/toolActivity.ts"]
}
const root = "apps/web"
const web = name => root + "/src/" + name
const config = root + "/vite.config.ts"
const setup = [root + "/test/i18n.ts", ...["longTempDir", "providerEnv", "gitEnv"].map(name => "packages/shared/src/testing/" + name + ".ts")]
const example = { id: "t3code", label: "T3 Code", root, tests: root + "/src", config, setup }
const floor = web("themeCssHooks.test.ts")

function checkout(t) {
  const cwd = process.cwd()
  const dir = mkdtempSync(join(tmpdir(), "smithers-consumers-"))
  t.after(() => { process.chdir(cwd); rmSync(dir, { recursive: true, force: true }) })
  process.chdir(dir)
  const files = new Set()
  const write = (path, contents = "export {}\n") => {
    files.add(path)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  const tests = () => [...files].filter(f => f.startsWith(root + "/src/") && /\.test\.tsx?$/.test(f)).sort()
  const plan = (changed, shared = [config, ...setup]) => affectedFiles(files, tests(), changed, root, undefined, shared)
  const select = (...changed) => plan(changed).selected.map(f => f.slice(root.length + 5))
  return { files, write, tests, plan, select }
}

// Enough of the real layout to give every changed path of both merges its
// real consumer, plus one test for each way a test can be affected.
function t3code(t) {
  const repo = checkout(t)
  const { write } = repo
  write("pnpm-workspace.yaml", "packages:\n  - apps/*\n  - apps/mobile-nitro/Modules/*\n  - evals\n  # Shared libraries.\n  - packages/*\n  - scripts\n\nallowBuilds:\n  esbuild: true\n")
  write("package.json", JSON.stringify({ name: "@t3tools/monorepo" }))
  for (const app of ["web", "mobile", "mobile-nitro", "server", "desktop"]) write("apps/" + app + "/package.json", JSON.stringify({ name: "@t3tools/" + app }))
  write("packages/contracts/package.json", JSON.stringify({ name: "@t3tools/contracts", exports: { ".": "./src/index.ts" } }))
  for (const name of ["shared", "client-runtime", "provider-acp", "provider-cursor", "provider-muse", "provider-opencode", "provider-pi"])
    write("packages/" + name + "/package.json", JSON.stringify({ name: "@t3tools/" + name, exports: { "./*": "./src/*.ts" } }))
  for (const file of new Set([...merges[57448], ...merges[57460]])) write(file, file.endsWith(".json") ? "{}\n" : undefined)
  write("packages/contracts/src/index.ts", 'export * from "./orchestrationV2"\nexport * from "./orchestratorMcp"\n')
  write("packages/shared/src/toolActivity.ts", 'import "@t3tools/contracts"\n')
  write("packages/client-runtime/src/work-log/presentation.ts", 'import "@t3tools/shared/toolActivity"\n')
  write("packages/client-runtime/src/work-log/threadFeed.ts", 'import "./presentation"\n')
  write(web("components/chat/MessagesTimeline.logic.ts"), 'import "@t3tools/client-runtime/work-log/presentation"\n')
  write(web("components/chat/turnDetailAnnouncement.ts"), 'import "./MessagesTimeline.logic"\n')
  write(web("components/chat/MessagesTimeline.logic.test.ts"), 'import "./MessagesTimeline.logic"\n')
  write(web("components/chat/turnDetailAnnouncement.test.ts"), 'import "./turnDetailAnnouncement"\n')
  write(web("session-logic.test.ts"), 'import { CommandItem } from "@t3tools/contracts"\n')
  // English is the source text. Vite expands the template to a glob.
  write(web("i18n/locales.ts"), 'export const DEFAULT_LOCALE = "en"\n')
  write(web("i18n/initializeI18n.ts"), 'import { DEFAULT_LOCALE } from "./locales"\n' +
    "export const load = (locale: string) => locale === DEFAULT_LOCALE ? {} : import(`./translations/${locale}.json`)\n")
  write(web("i18n/runtime.ts"), "export const getFormattingLocale = () => undefined\n")
  write(web("main.tsx"), 'import "./i18n/initializeI18n"\n')
  write(web("main.test.ts"), 'import { vi } from "vite-plus/test"\nvi.mock("./i18n/runtime", () => ({}))\nawait import("./main")\n')
  write(web("lib/formatBytes.ts"), 'import "../i18n/runtime"\n')
  write(web("lib/formatBytes.test.ts"), 'import "./formatBytes"\n')
  write(web("state/session.ts"))
  write(web("hooks/useFileMetadata.test.ts"), 'import { vi } from "vite-plus/test"\nvi.mock(import("../state/session"), () => ({ useEnvironmentScope: () => true }))\n')
  write(floor, 'import * as NodeFS from "node:fs"\nexport const source = NodeFS.readdirSync(import.meta.dirname, { recursive: true })\n')
  // The other clients load the mobile catalog. One reaches across packages.
  write("apps/mobile/src/i18n/initializeI18n.ts", 'export const de = () => require("./translations/de.json")\n')
  write("apps/mobile-nitro/src/i18n/messages.ts", 'export const de = () => import("../../../mobile/src/i18n/translations/de.json", { with: { type: "json" } })\n')
  write(root + "/vite/tailwind.ts")
  write(web("branding.logic.ts"))
  write(config, 'import pkg from "./package.json" with { type: "json" }\nimport "./vite/tailwind"\nimport "./src/branding.logic"\n' +
    'export default { version: pkg.version, licenses: new URL("../../third-party-licenses.config.json", import.meta.url) }\n')
  write("third-party-licenses.config.json", "{}\n")
  write(setup[0], 'import { DEFAULT_LOCALE } from "../src/i18n/locales"\n')
  for (const file of setup.slice(1)) write(file, 'import * as NodeFS from "node:fs"\nNodeFS.mkdtempSync("t3-")\n')
  return repo
}

test("merges 57448 and 57460 trace every changed file instead of running every web test", t => {
  const { plan, tests } = t3code(t)
  const reached = ["components/chat/MessagesTimeline.logic.test.ts", "components/chat/turnDetailAnnouncement.test.ts", "main.test.ts", "session-logic.test.ts"].map(web)
  for (const [merge, changed] of Object.entries(merges)) {
    const result = plan(changed)
    assert.equal(result.code, "selected", merge)
    assert.deepEqual(result.selected, [...reached, floor].sort(), merge)
    assert.ok(result.selected.length < tests().length)
    // Each of the 38 to 40 paths has its own verdict. None needs a fallback.
    assert.deepEqual(result.inputs.map(input => input.file), changed)
    assert.ok(result.inputs.every(input => input.code === undefined))
    for (const input of result.inputs.filter(input => input.file.startsWith("apps/mobile/"))) {
      assert.equal(input.tests, 0)
      assert.deepEqual(input.consumers, [])
      assert.equal(input.why, "No import, glob, file URL or path string in the tests, their setup or the configuration names this @t3tools/mobile file. Tests with untraced reads still run")
    }
    for (const input of result.inputs.filter(input => /^apps\/web\/.*\.json$/.test(input.file))) {
      assert.equal(input.tests, 1)
      assert.deepEqual(input.consumers, [web("i18n/initializeI18n.ts")])
    }
    for (const input of result.inputs.filter(input => /^(apps\/server|packages\/provider-)/.test(input.file))) assert.equal(input.tests, 0)
    // The expensive part of both merges is the contract every feature imports.
    assert.deepEqual(result.widest, { file: "packages/contracts/src/orchestrationV2.ts", tests: 3 })
    assert.deepEqual(result.untraced, { tests: 1, modules: [{ module: floor, cause: "reads a path the graph cannot resolve through node:fs readdirSync", tests: 1 }] })
  }
})

test("a translation reaches exactly the tests that can load it", t => {
  const { select, plan, write } = t3code(t)
  assert.deepEqual(select(...translations("mobile")), ["themeCssHooks.test.ts"])
  assert.deepEqual(select(...translations("web")), ["main.test.ts", "themeCssHooks.test.ts"])
  // A new locale matches the same glob. A removed one cannot be traced.
  write(web("i18n/translations/it.json"), "{}\n")
  assert.deepEqual(select(web("i18n/translations/it.json")), ["main.test.ts", "themeCssHooks.test.ts"])
  const removed = plan([web("i18n/translations/nl.json")])
  assert.equal(removed.code, "deleted-input")
  assert.equal(removed.selected.length, 7)
  assert.equal(removed.reason, "Every test runs because apps/web/src/i18n/translations/nl.json was deleted or is not tracked, so the tests that used it cannot be traced.")
  // A typed mock names its module. It no longer runs on every change.
  assert.deepEqual(select(web("state/session.ts")), ["hooks/useFileMetadata.test.ts", "themeCssHooks.test.ts"])
})

test("positive controls: every way a web test reads a translation selects it", t => {
  const { select, plan, write } = t3code(t)
  const mobile = "apps/mobile/src/i18n/translations/de.json"
  const de = web("i18n/translations/de.json")
  const controls = {
    // A literal file URL names one file, whatever reads it.
    "literal.test.ts": 'import * as NodeFS from "node:fs"\nNodeFS.readFileSync(new URL("./i18n/translations/de.json", import.meta.url), "utf8")\n',
    "wrapped.test.ts": 'import { readFile } from "node:fs/promises"\nimport { fileURLToPath } from "node:url"\nawait readFile(fileURLToPath(new URL("./i18n/translations/de.json", import.meta.url)))\n',
    "glob.test.ts": 'export const catalogs = import.meta.glob(["./i18n/translations/*.json", "!./i18n/translations/en.json"], { eager: true })\n',
    "directory.test.ts": 'export const catalogs = new URL("./i18n/translations/", import.meta.url)\n',
    "snapshot.test.ts": 'import { expect } from "vite-plus/test"\nawait expect("{}").toMatchFileSnapshot("./i18n/translations/de.json")\n',
    // The mobile catalog is reachable from web by path, by package and by pattern.
    "relative.test.ts": 'import de from "../../mobile/src/i18n/translations/de.json"\n',
    "package.test.ts": 'import de from "@t3tools/mobile/translations/de.json"\n',
    "template.test.ts": "export const load = (locale: string) => import(`../../mobile/src/i18n/translations/${locale}.json`)\n",
    "nested.test.ts": "export const load = (locale: string) => new URL(`../../mobile/src/i18n/${locale}`, import.meta.url)\n",
    // A helper outside the graph can open a plain path from the project root or the checkout.
    "strings.test.ts": 'import { loadCatalog } from "catalog-fixtures"\nloadCatalog("src/i18n/translations/de.json")\nloadCatalog("apps/mobile/src/i18n/translations/de.json")\n',
    // A computed path could be any file, so the test runs on every change.
    "computed.test.ts": 'import { readFileSync } from "node:fs"\nexport const load = (file: string) => readFileSync(file, "utf8")\n'
  }
  write("apps/mobile/package.json", JSON.stringify({ name: "@t3tools/mobile", exports: { "./*": "./src/i18n/*" } }))
  for (const [name, text] of Object.entries(controls)) write(web(name), text)
  const always = ["computed.test.ts", "themeCssHooks.test.ts"]
  assert.deepEqual(select(de), ["computed.test.ts", "directory.test.ts", "glob.test.ts", "literal.test.ts", "main.test.ts", "snapshot.test.ts", "strings.test.ts", "themeCssHooks.test.ts", "wrapped.test.ts"])
  assert.deepEqual(select(mobile), ["computed.test.ts", "nested.test.ts", "package.test.ts", "relative.test.ts", "strings.test.ts", "template.test.ts", "themeCssHooks.test.ts"])
  // Another locale reaches the patterns but not the literal names.
  assert.deepEqual(select(web("i18n/translations/fr.json")), ["computed.test.ts", "directory.test.ts", "glob.test.ts", "main.test.ts", "themeCssHooks.test.ts"])
  assert.deepEqual(select("apps/mobile/src/i18n/translations/fr.json"), ["computed.test.ts", "nested.test.ts", "template.test.ts", "themeCssHooks.test.ts"])
  assert.deepEqual(select("apps/server/src/mcp/OrchestratorMcpService.ts"), always)
  const { inputs: [input], untraced } = plan([mobile])
  assert.equal(input.tests, 5)
  // The five tests, and the mobile module that the nested pattern pulls in.
  assert.equal(input.why, "Named by an import, glob, file URL or path string in 6 modules")
  assert.deepEqual(untraced.modules.map(entry => entry.cause), ["reads a path the graph cannot resolve through node:fs readFileSync",
    "reads a path the graph cannot resolve through node:fs readdirSync"])
})

test("inputs without a traceable consumer keep the full run and say why", t => {
  const { plan, write, tests } = t3code(t)
  for (const file of [root + "/tsconfig.json", root + "/components.json", root + "/.storybook/theme.json", web("index.css"),
    web("__mocks__/session.ts"), "pnpm-lock.yaml", "evals/cases/titles.json", root + "/src/assets/model.glb"]) write(file, "")
  const expected = {
    [root + "/package.json"]: ["manifest-input", "apps/web/package.json changes package resolution or compiler settings"],
    [root + "/tsconfig.json"]: ["manifest-input", "apps/web/tsconfig.json changes package resolution or compiler settings"],
    // Tools find these by name or parse them for further imports.
    [root + "/components.json"]: ["untraced-input", "apps/web/components.json is not a module, JSON file or static asset in a package source directory, so its consumers cannot be traced"],
    [root + "/.storybook/theme.json"]: ["untraced-input", "apps/web/.storybook/theme.json is not a module, JSON file or static asset in a package source directory, so its consumers cannot be traced"],
    [web("index.css")]: ["untraced-input", "apps/web/src/index.css is not a module, JSON file or static asset in a package source directory, so its consumers cannot be traced"],
    [root + "/src/assets/model.glb"]: ["untraced-input", "apps/web/src/assets/model.glb is not a module, JSON file or static asset in a package source directory, so its consumers cannot be traced"],
    "evals/cases/titles.json": ["outside-graph", "evals/cases/titles.json is outside the workspace packages that the import graph covers"],
    "pnpm-lock.yaml": ["outside-graph", "pnpm-lock.yaml is outside the workspace packages that the import graph covers"],
    [web("__mocks__/session.ts")]: ["infrastructure-input", "apps/web/src/__mocks__/session.ts is shared test infrastructure: configuration, setup, ambient types, mocks or scripts"],
    [config]: ["infrastructure-input", "apps/web/vite.config.ts is shared test infrastructure: configuration, setup, ambient types, mocks or scripts"],
    [setup[1]]: ["infrastructure-input", "packages/shared/src/testing/longTempDir.ts is shared test infrastructure: configuration, setup, ambient types, mocks or scripts"],
    // Imported by a setup file or by the configuration, so every test loads them.
    [setup[0]]: ["shared-input", "apps/web/test/i18n.ts runs for every test in the reviewed configuration"],
    [web("i18n/locales.ts")]: ["shared-input", "apps/web/src/i18n/locales.ts is loaded by apps/web/test/i18n.ts, which runs for every test in the reviewed configuration"],
    [root + "/vite/tailwind.ts"]: ["shared-input", "apps/web/vite/tailwind.ts is loaded by apps/web/vite.config.ts, which runs for every test in the reviewed configuration"],
    [web("branding.logic.ts")]: ["shared-input", "apps/web/src/branding.logic.ts is loaded by apps/web/vite.config.ts, which runs for every test in the reviewed configuration"]
  }
  for (const [file, [code, sentence]] of Object.entries(expected)) {
    const result = plan([file])
    assert.equal(result.code, code, file)
    assert.equal(result.reason, "Every test runs because " + sentence + ".")
    assert.deepEqual(result.selected, tests(), file)
  }
  // One translation cannot hide the inputs beside it. Each is listed.
  const mixed = plan([translations("mobile")[0], "pnpm-lock.yaml", root + "/package.json"])
  assert.equal(mixed.code, "outside-graph")
  assert.deepEqual(mixed.inputs, [{ file: "pnpm-lock.yaml", code: "outside-graph" }, { file: root + "/package.json", code: "manifest-input" }])
  const drifted = plan([translations("mobile")[0]], [config, root + "/test/removed.ts"])
  assert.equal(drifted.reason, "Every test runs because the reviewed configuration names apps/web/test/removed.ts, which is not in this checkout.")
  assert.deepEqual(drifted.selected, tests())
  // Without the declared setup files their imports look like ordinary modules.
  assert.equal(plan([web("i18n/locales.ts")], []).code, "selected")
  assert.deepEqual(plan(["README.md", "docs/user/00_intro.md"]), { selected: [], code: "unchanged", reason: "No changes to test inputs" })
})

test("package boundaries come from the workspace file, not from a directory name", t => {
  const { plan, write, select, tests } = t3code(t)
  const mobile = translations("mobile")[0]
  // A data file is only traced inside a package the workspace declares.
  write("pnpm-workspace.yaml", "packages:\n  - 'apps/*'\n  - \"packages/**\"\n  - '!apps/mobile'\n")
  assert.equal(plan([mobile]).code, "untraced-input")
  assert.deepEqual(select(translations("web")[0]), ["main.test.ts", "themeCssHooks.test.ts"])
  write("pnpm-workspace.yaml", "catalog:\n  effect: 4.2.0\n")
  assert.deepEqual(plan([mobile]).selected, tests())
  // Unknown boundaries would turn workspace imports into skipped dependencies.
  write("pnpm-workspace.yaml", "packages:\n  - apps/@(web|mobile)\n")
  const unreadable = plan([web("lib/formatBytes.ts")])
  assert.equal(unreadable.reason, "Every test runs because pnpm-workspace.yaml uses a pattern the selector cannot read, so package boundaries are unknown.")
  assert.deepEqual(unreadable.selected, tests())
})

test("globs follow Vite syntax and unsupported patterns stay open", t => {
  const { select, write } = t3code(t)
  for (const file of ["data/a.json", "data/deep/b.json", "data/deep/c.txt", "data/d.png", "data/e.json"]) write(web(file), "")
  write(web("braces.test.ts"), 'import.meta.glob("./data/**/*.{json,txt}")\n')
  write(web("single.test.ts"), 'import.meta.glob("./data/?.json")\n')
  write(web("rooted.test.ts"), 'import.meta.glob("/src/data/deep/*")\n')
  write(web("modules.test.ts"), 'import.meta.glob("./state/*.ts")\n')
  write(web("extended.test.ts"), 'import.meta.glob("./data/+(a|e).json")\n')
  write(web("alias.test.ts"), 'import.meta.glob("~/data/*.json")\n')
  write(web("examples.test.ts"), 'import.meta.glob("../node_modules/pdfjs-dist/cmaps/*.bcmap")\n')
  const always = ["alias.test.ts", "extended.test.ts", "themeCssHooks.test.ts"]
  const plus = (...names) => [...names, ...always].sort()
  assert.deepEqual(select(web("data/a.json")), plus("braces.test.ts", "single.test.ts"))
  assert.deepEqual(select(web("data/deep/b.json")), plus("braces.test.ts", "rooted.test.ts"))
  assert.deepEqual(select(web("data/deep/c.txt")), plus("braces.test.ts", "rooted.test.ts"))
  assert.deepEqual(select(web("data/d.png")), always)
  // A glob over modules imports them, so their own imports count too.
  write(web("state/session.ts"), 'import "../i18n/runtime"\n')
  assert.deepEqual(select(web("i18n/runtime.ts")), plus("hooks/useFileMetadata.test.ts", "lib/formatBytes.test.ts", "main.test.ts", "modules.test.ts"))
})

test("syntax names what a module can read and why it stays open", () => {
  const facts = text => syntax("apps/web/src/input.ts", text)
  const cause = text => facts(text).cause
  // Resolved: each form names its files.
  assert.deepEqual(facts('vi.mock(import("./state/session"), () => ({}))').edges, [["./state/session"]])
  assert.equal(facts('vi.mock(import("./state/session"), () => ({}))').open, false)
  assert.deepEqual(facts("import(`./translations/${locale}.json`)").globs, [["./translations/", ".json"]])
  assert.deepEqual(facts('import.meta.glob(["./a/*.json", "!./a/skip.json", "/src/b/**"])').globs, ["./a/*.json", "/src/b/**"])
  assert.deepEqual(facts('new Worker(new URL("./image.worker.ts?worker", import.meta.url))').refs, ["./image.worker.ts"])
  assert.deepEqual(facts("new URL(`../${file}`, import.meta.url)").globs, [["../", ""]])
  assert.deepEqual(facts('import.meta.resolve("react")').edges, [["react"]])
  assert.equal(facts('new URL("https://t3.codes/docs", import.meta.url)').open, false)
  // Only a string shaped like a relative file path is a candidate.
  assert.deepEqual(facts('load("fixtures/de.json", "./en.json", "de.json", "https://t3.codes/a.json", "Settings/General", "/locales/de.json")').hints, ["fixtures/de.json", "./en.json"])
  for (const text of [
    'import * as NodeFS from "node:fs"; NodeFS.mkdtempSync("t3-"); NodeFS.writeFileSync(file, text); NodeFS.rmSync(dir)',
    'import type { Plugin } from "vite"; import { type ChildProcess } from "node:child_process"',
    'import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer"',
    'import { NodeHttpServer } from "@effect/platform-node"',
    'it.each(["use __dirname and __filename"])("keeps %j", input => input)',
    'code.replaceAll("import.meta.url", JSON.stringify(target))',
    "const fs = { readFile }; diskImage.readFile(path); editor.fs.readFileSync(path)",
    'import { expect, it } from "vite-plus/test"'
  ]) assert.equal(facts(text).open, false, text)
  // Unresolved: the first cause is the sentence a maintainer can act on.
  const open = {
    'vi.mock(import(name), () => ({}))': "imports a computed path",
    "import(`~/translations/${locale}.json`)": "imports a computed path",
    "import(`./translations/${locale}`)": "imports a computed path",
    "import.meta.glob(patterns)": "globs a computed pattern",
    'import.meta.glob("~/data/*.json")': "globs ~/data/*.json, which is not a relative path",
    'import * as NodeChildProcess from "node:child_process"': "imports node:child_process",
    'import { createServer } from "vite-plus"': "imports vite-plus",
    'import * as NodeServices from "@effect/platform-node/NodeServices"': "imports @effect/platform-node/NodeServices",
    'import { NodeFileSystem } from "@effect/platform-node"': "imports @effect/platform-node",
    'const load = () => import("node:child_process")': "loads node:child_process at run time",
    'const fs = require("node:fs")': "loads node:fs at run time",
    'import fs = require("node:fs")': "loads node:fs at run time",
    "describe(import.meta)": "passes import.meta to code the graph cannot follow",
    'export * from "node:fs"': "re-exports node:fs",
    'import * as NodeFS from "node:fs"; NodeFS.readdirSync(dir)': "reads a path the graph cannot resolve through node:fs readdirSync",
    'import { promises as fsp } from "node:fs"; fsp.copyFile(from, to)': "reads a path the graph cannot resolve through node:fs copyFile",
    // A plain string is relative to the working directory, not to the module.
    'import { existsSync } from "node:fs"; existsSync("fixtures/de.json")': "reads a path the graph cannot resolve through node:fs existsSync",
    'import * as NodeFS from "node:fs"; promisify(NodeFS.readFile)': "passes node:fs to code the graph cannot follow",
    'import { readFile } from "node:fs/promises"; export { readFile }': "passes node:fs to code the graph cannot follow",
    "fileURLToPath(import.meta.url)": "uses import.meta.url outside new URL(path, import.meta.url)",
    "new URL(name, import.meta.url)": "builds a file URL from a computed path",
    'new URL("/etc/hosts", import.meta.url)': "builds a file URL from a computed path",
    "const here = import.meta.dirname": "uses import.meta.dirname",
    "import.meta.resolve(name)": "resolves a computed path",
    "const here = __dirname": "uses __dirname",
    "process.cwd()": "uses process.cwd",
    "expect(text).toMatchFileSnapshot(path)": "compares a snapshot file at a computed path",
    "const broken =": "does not parse"
  }
  for (const [text, why] of Object.entries(open)) {
    assert.equal(cause(text), why, text)
    assert.equal(facts(text).open, true, text)
  }
})

test("the declaration graph of Effect keeps its reviewed rules", () => {
  const open = text => syntax("packages/effect/src/input.ts", text, true).open
  // It has no glob or file URL edges, so those forms stay open there.
  assert.equal(open('import.meta.glob("./templates/*")'), true)
  assert.equal(open('vi.mock(import("./x"), () => ({}))'), true)
  assert.equal(open('import * as fs from "node:fs"; fs.readFileSync(new URL("./x.json", import.meta.url))'), true)
  assert.equal(open("import(`./locales/${name}.ts`)"), true)
  assert.equal(open("import(`./locales/${name}.json`)"), false)
  assert.equal(open('import * as NodeChildProcess from "node:child_process"; const here = import.meta.dirname'), false)
  assert.equal(open('import { promises as fsp } from "node:fs"; fsp.readFile(file)'), false)
  assert.deepEqual(Object.keys(syntax("packages/effect/src/input.ts", "export const a = 1", true)).sort(), ["dynamic", "edges", "open", "symbols"])
})

test("the command reads the change from git and reports one plan", async t => {
  const { write } = t3code(t)
  const mobile = translations("mobile")[0]
  const de = translations("web")[0]
  write("pnpm-lock.yaml", "")
  write("package.json", JSON.stringify({ name: "@t3tools/monorepo", scripts: { test: "vp test" }, smithers: { example: "t3code" } }))
  write(".gitignore", "node_modules\n")
  execFileSync("git", ["init", "-q"])
  execFileSync("git", ["config", "core.autocrlf", "false"])
  execFileSync("git", ["add", "."])
  execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "Base"])
  const lines = []
  const log = t.mock.method(console, "log", line => { lines.push(line) })
  const report = async () => {
    lines.length = 0
    await workspace(example, { "dry-run": true })
    return JSON.parse(lines[0])
  }
  // Both merges begin with the mobile catalog, which used to stop the trace.
  write(mobile, '{"activity.command":"Befehl"}\n')
  write(de, '{"activity.command":"Befehl"}\n')
  const plan = await report()
  assert.deepEqual([plan.project, plan.code, plan.total, plan.changed], ["t3code", "selected", 7, [mobile, de]])
  assert.deepEqual(plan.selected, [web("main.test.ts"), floor])
  // An untracked locale is an input. A removed one keeps the full run.
  write(web("i18n/translations/it.json"), "{}\n")
  assert.deepEqual((await report()).changed, [mobile, de, web("i18n/translations/it.json")])
  rmSync(translations("web")[1])
  const removed = await report()
  assert.equal(removed.code, "deleted-input")
  assert.equal(removed.selected.length, 7)
  log.mock.restore()
  // A configuration that was not reviewed runs everything and says so.
  const cli = fileURLToPath(new URL("../bin/affected/cli.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [cli, "affected", "--dry-run"], { encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  const unreviewed = JSON.parse(result.stdout)
  assert.equal(unreviewed.code, "unreviewed-config")
  assert.equal(unreviewed.reason, "Every test runs because apps/web/vite.config.ts differs from the reviewed configuration.")
  assert.equal(unreviewed.selected.length, 7)
})
