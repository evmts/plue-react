/** Source-only, framework-free component styles; checks and Bun suite mirror ui-styleguide. */
import { WorkspaceSources } from "@smthrs/repo-targets"
import { Smithers } from "@smthrs/targets"

const cwd = "packages/smithers/ui/ui-css"
const sources = Smithers.glob("//packages/smithers/ui/ui-css/src/**/*.ts")
const styleguide = Smithers.Target.subtree("//packages/smithers/ui/ui-styleguide/...", "sourceFiles")
/**
 * The sources of every workspace package this one's manifest reaches, one
 * file group each (sources, manifest and compiler configuration). The
 * typecheck and the suites resolve those packages through the links pnpm
 * installed, so a confined run is shown them and its key covers them.
 */
const workspaceSources = WorkspaceSources({ cwd })
const reads = Object.values(workspaceSources)

const sourceFiles = Smithers.Filegroup({ srcs: [sources], cwd })
const check = Smithers.Typecheck({
  srcs: [sources],
  tsconfig: Smithers.file("tsconfig.json"),
  buildMode: false,
  incremental: false,
  cwd
}).provide(sourceFiles, ...reads)
const unitTests = Smithers.NodeTest({
  runtime: Smithers.Runtime.Bun({ version: ">=1.4.0" }),
  runner: Smithers.testSuite(["tests"]),
  srcs: [sources, Smithers.glob("//packages/smithers/ui/ui-css/tests/**/*.ts"), Smithers.file("bunfig.toml"), Smithers.file("package.json")],
  cwd
}).provide(styleguide, ...reads)
const docsFiles = Smithers.Filegroup({
  srcs: [Smithers.file("README.md"), Smithers.file("package.json")],
  cwd
})

const bench = Smithers.NodeBench({
  runtime: Smithers.Runtime.Bun({ version: ">=1.4.0" }),
  entry: Smithers.file("bench/run.ts"),
  srcs: [sources, Smithers.file("bench/run.ts")],
  cache: true,
  cwd
}).provide(styleguide)

export const Package = Smithers.Package({
  targets: { bench, sourceFiles, check, unitTests, docsFiles, ...workspaceSources }
})
