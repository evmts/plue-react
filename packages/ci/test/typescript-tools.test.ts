import { Smithers as S } from "@smthrs/targets"
import { plannedArgv, plannedCalls } from "@smthrs/targets/test-support/plan"
import { expect, it } from "vitest"
import { homepage, read, toolGuide } from "./docFiles.ts"
import { Package as example } from "./fixtures/typescript-tools.ts"

const guide = read(toolGuide).replaceAll("\r\n", "\n")
const sections = guide.split(/^### /m).slice(1).map((section) => {
  const [name, ...lines] = section.split("\n")
  return { name, body: lines.join("\n").split(/^## /m)[0]! }
})
const metadata = S.Target.metadata

// Keep every logo and section paired with a behavioral check, even when a tool is added or renamed.
const covered: string[] = []
const tool = (name: string, snippets: string[], check: () => void) => {
  covered.push(name)
  it(name, () => {
    const section = sections.find((section) => section.name === name)?.body
    expect(section).toBeDefined()
    for (const snippet of snippets) expect(section).toContain("`" + snippet + "`")
    check()
  })
}

it("covers exactly the linked tools and the guide's code review agents", () => {
  const page = read(homepage)
  const ecosystem = page.match(/<section [^>]*aria-labelledby="tool-heading"[^>]*>([\s\S]*?)<\/section>/)?.[1]
  const names = [...(ecosystem ?? "").matchAll(/<a [^>]+>/g)].map(([tag]) => {
    const name = tag.match(/aria-label="([^"]+)"/)?.[1]
    if (name === undefined) throw new Error("Missing tool name in " + tag)
    const anchor = name.toLowerCase().replace(/[^a-z0-9 -]/g, "").replaceAll(" ", "-")
    expect(tag).toContain("href=\"/docs/reference/typescript-tools#" + anchor + "\"")
    return name
  })
  const agents = [...page.matchAll(/<span class="agent-chip" title="([^"]+)">/g)]
    .map((match) => match[1]!).filter((name) => covered.includes(name))
  expect(agents.sort()).toEqual(["Claude Code", "Codex"])
  expect([...names, ...agents].sort()).toEqual([...covered].sort())
  expect(sections.map((section) => section.name).sort()).toEqual([...covered].sort())
})

const runtime = S.Runtime.Node({ version: ">=26.4.0" })
const packageManager = S.PackageManager.Pnpm({ version: "11.21.0", runtime })
const packageJson = S.file("package.json")
const sources = [S.glob("src/**/*.ts")]
const tsconfig = S.file("tsconfig.json")
const entries = [S.file("src/index.ts")]
const build = { packageManager, srcs: sources, tsconfig, entries, outDir: "dist" }
const tests = [S.glob("test/**/*.test.ts")]
const suite = { packageManager, sources, tests, config: S.file("vitest.config.ts") }

tool("TypeScript", ["S.Typecheck", "S.TsBuild", "S.DtsBuild", "tsconfig"], () => {
  const check = S.Typecheck({ packageManager, srcs: sources, tsconfig, buildMode: false, incremental: false })
  expect(plannedArgv(check)).toEqual(["pnpm", "exec", "vibelang", "-p", "tsconfig.json", "--noEmit"])
  expect(metadata(S.TsBuild({ ...build, tool: { name: "tsc" }, format: "esm" })).outputs?.paths).toEqual(["dist/esm"])
  expect(plannedArgv(S.DtsBuild({ ...build, tool: { name: "tsc", declarationMap: false } }))).toContain(
    "--emitDeclarationOnly"
  )
})

tool("Vitest", [
  "S.Vitest",
  "S.VitestWatch",
  "S.VitestCoverage",
  "S.Target.mergeAll({ test, lint }).provide(pnpmInstall)"
], () => {
  // Compile and import the exact example as a normal TS module. Never eval Markdown.
  const blocks = [...guide.matchAll(/^```ts\n([\s\S]+?)^```$/gm)]
  expect(blocks).toHaveLength(1)
  const statement = guide.match(/`(import [^`]+)`/)?.[1]
  expect(read("test/fixtures/typescript-tools.ts").replaceAll("\r\n", "\n")).toBe(statement + "\n\n" + blocks[0]![1])
  const { test, pnpmInstall } = example
  expect(metadata(test).dependencies).toContain(pnpmInstall)
  expect(metadata(test).inputs).toContainEqual(tests[0])
  expect(metadata(test).attrs).toMatchObject({ units: "file" })
  const watch = S.VitestWatch({ ...suite, environment: "node" })
  expect(plannedArgv(watch)).toContain("watch")
  const coverage = S.VitestCoverage({
    ...suite,
    provider: "v8",
    reportsDirectory: "coverage",
    thresholds: { branches: 80, lines: 80, statements: 80, functions: 80 }
  })
  expect(plannedArgv(coverage)).toContain("--coverage.thresholds.lines=80")
  const group = S.Target.mergeAll({
    test: S.Vitest(suite),
    lint: S.Dprint({ packageManager, sources, config: S.file("dprint.json"), fix: false })
  }).provide(pnpmInstall)
  for (const target of Object.values(group)) expect(metadata(target).dependencies).toContain(pnpmInstall)
})

tool("Vite", ["S.Vitest", "config: S.file(\"vite.config.ts\")"], () => {
  expect(metadata(S.Vitest({})).inputs).toContainEqual(S.glob("vite.config.*"))
  const config = S.file("vite.config.ts")
  const target = S.Vitest({ ...suite, config })
  expect(metadata(target).inputs).toContainEqual(config)
  expect(plannedArgv(target)).toContain("vite.config.ts")
})

tool("VibeLang", ["tsc", "S.TsBuild", ".ts", ".vibe"], () => {
  const srcs = [...sources, S.glob("src/**/*.vibe")]
  const target = S.TsBuild({ ...build, srcs, tool: { name: "tsc" }, format: "esm" })
  expect(metadata(target).inputs).toEqual(expect.arrayContaining(srcs))
  expect(plannedArgv(target)).toEqual(["pnpm", "exec", "vibelang", "-p", "tsconfig.json"])
})

tool("Rspack", ["S.Bundler.Rspack", ".resolve", ".build"], () => {
  const config = S.file("rspack.config.ts")
  const bundler = S.Bundler.Rspack({ config })
  const files = S.Filegroup({ srcs: sources })
  const graph = bundler.resolve({ entries: ["src/index.ts"], universe: [files] })
  const bundle = bundler.build({ graph, environment: "client", mode: "production", outDirs: ["dist"] })
  expect(metadata(graph).inputs).toContainEqual(config)
  expect(metadata(graph).dependencies).toContain(files)
  expect(metadata(bundle).dependencies).toContain(graph)
  expect(metadata(bundle).outputs?.paths).toEqual(["dist"])
})

tool(
  "tsup",
  ["tool: { name: \"tsup\", external: [\"react\"] }", "S.TsBuild", "tool: { name: \"tsup\" }", "S.DtsBuild"],
  () => {
    const bundle = S.TsBuild({ ...build, tool: { name: "tsup", external: ["react"] }, format: "esm" })
    const types = S.DtsBuild({ ...build, tool: { name: "tsup" } })
    expect(plannedArgv(bundle).slice(2, 6)).toEqual(["tsup", "src/index.ts", "--format", "esm"])
    expect(plannedArgv(bundle).slice(-2)).toEqual(["--external", "react"])
    expect(plannedArgv(types).slice(2, 5)).toEqual(["tsup", "src/index.ts", "--dts-only"])
  }
)

tool("ESLint", ["S.EsLint", "fix: false", "maxWarnings"], () => {
  const target = S.EsLint({
    packageManager,
    sources,
    configs: [S.file("eslint.config.js")],
    fix: false,
    maxWarnings: 0
  })
  expect(plannedArgv(target)).toEqual([
    "pnpm",
    "exec",
    "eslint",
    "--config",
    "eslint.config.js",
    "--max-warnings",
    "0",
    "src/**/*.ts"
  ])
})

tool("Biome", ["S.BiomeCheck"], () => {
  const target = S.BiomeCheck({
    packageManager,
    sources: entries,
    config: S.file("biome.json"),
    lint: true,
    format: true
  })
  expect(plannedCalls(target).map((call) => call.payload["argv"])).toEqual(
    ["lint", "format"].map((verb) => ["pnpm", "exec", "biome", verb, "--config-path=biome.json", "src/index.ts"])
  )
})

tool("dprint", ["S.Dprint"], () => {
  const config = S.file("dprint.json")
  const fmt = S.Dprint({ packageManager, sources, config, fix: false })
  expect(plannedArgv(fmt)).toEqual(["pnpm", "exec", "dprint", "check", "--config", "dprint.json"])
  expect(metadata(fmt).inputs).toContainEqual(config)
  expect(metadata(example.test).inputs).not.toContainEqual(config)
})

for (const name of ["knip", "depcheck"] as const) {
  tool(name === "knip" ? "Knip" : name, ["S.DepsLint", `tool: "${name}"`], () => {
    const lint = S.DepsLint({
      packageManager,
      packageJson,
      sources,
      tool: name,
      ignoreBinaries: [],
      ignoreDependencies: []
    })
    expect(metadata(lint).inputs).toEqual(expect.arrayContaining([packageJson, ...sources]))
    expect(plannedArgv(lint)).toEqual(["pnpm", "exec", name, ...(name === "knip" ? ["--dependencies"] : [])])
  })
}

const pkg = { packageManager, packageJson, artifacts: [S.glob("dist/**")] }
tool("publint", ["S.PackageLint", "artifacts", ".provide(build)"], () => {
  const compiled = S.TsBuild({ ...build, tool: { name: "tsc" }, format: "esm" })
  const lint = S.PackageLint({ ...pkg, strict: true, pack: true, attw: false }).provide(compiled)
  expect(metadata(lint).dependencies).toContain(compiled)
  expect(metadata(lint).inputs).toContainEqual(pkg.artifacts[0])
  expect(plannedArgv(lint)).toEqual(["pnpm", "exec", "publint", "--strict"])
})

tool("Are the types wrong?", ["S.PackageLint", "pack: true", "attw: true"], () => {
  const lint = S.PackageLint({ ...pkg, strict: false, pack: true, attw: true })
  expect(plannedCalls(lint)[1]?.payload["argv"]).toEqual(["pnpm", "exec", "attw", "--pack", "."])
})

tool("sort-package-json", ["S.SortPackageJson", "check: true"], () => {
  const target = S.SortPackageJson({ packageManager, manifests: [packageJson], check: true })
  expect(plannedArgv(target)).toEqual(["pnpm", "exec", "sort-package-json", "--check", "package.json"])
})

tool("TypeDoc", ["S.TypedocDocs"], () => {
  const config = S.file("typedoc.json")
  const target = S.TypedocDocs({
    packageManager,
    sources,
    config,
    tsconfig,
    entryPoints: entries,
    plugin: [],
    outDir: "docs/api"
  })
  expect(metadata(target).inputs).toEqual(expect.arrayContaining([config, ...sources]))
  expect(plannedArgv(target)).toEqual(expect.arrayContaining(["typedoc", "--options", "typedoc.json", "src/index.ts"]))
})

tool("Node.js", ["S.Runtime.Node", "S.NodeTest"], () => {
  const target = S.NodeTest({ runtime, runner: S.testRunner([S.file("test/a.test.ts")]), srcs: sources })
  expect(plannedArgv(target)).toEqual(["node", "--test", "test/a.test.ts"])
})

tool("Bun", ["S.Runtime.Bun", "S.PackageManager.BunPackages"], () => {
  const bun = S.PackageManager.BunPackages({ runtime: S.Runtime.Bun({ version: ">=1.4.0" }) })
  expect(plannedArgv(S.Vitest({ packageManager: bun })).slice(0, 5)).toEqual(["bun", "x", "--bun", "vitest", "run"])
})

tool("pnpm", ["S.Pnpm.Install()"], () => {
  expect(metadata(example.pnpmInstall).inputs).toEqual(expect.arrayContaining([packageJson, S.file("pnpm-lock.yaml")]))
  expect(metadata(example.test).dependencies).toContain(example.pnpmInstall)
})

tool("npm", ["S.Npm.Pack", "S.NpmPublish", "dryRun: true"], () => {
  expect(metadata(S.Npm.Pack({ manifest: packageJson })).inputs).toContainEqual(packageJson)
  const publish = S.NpmPublish({
    ...pkg,
    registry: "https://registry.npmjs.org",
    access: "public",
    provenance: false,
    tag: "latest"
  })
  expect(plannedArgv(publish)).toEqual(expect.arrayContaining(["publish", "--dry-run"]))
})

const workspace = {
  repository: "git+https://example.invalid/tools.git",
  cache: S.Cache({ directory: ".flows" })
}

tool("Yarn", ["S.PackageManager.Yarn", "yarn.lock"], () => {
  const manifest = S.file("//package.json")
  const options = { manifest, lockfile: S.file("//yarn.lock"), version: "4.1.0" }
  const yarn = S.Workspace("tools", {
    ...workspace,
    runtime: S.Runtime.Node({ manifest }),
    packageManager: S.PackageManager.Yarn(options),
    nodeModules: S.Npm.NodeModules({ packageJson: manifest })
  })
  expect(yarn.packageManager).toMatchObject({ ...options, _tag: "YarnPackageManager" })
  expect(() => S.PackageManager.Yarn({ ...options, version: " " })).toThrow()
})

tool("mise", ["S.Mise", "S.Mise.bin"], () => {
  const config = S.file("//mise.toml")
  const mise = S.Mise({ config })
  expect(S.Workspace("tools", { ...workspace, toolchains: [mise] }).toolchains).toContain(mise)
  const command = S.Shell.Run({ bin: S.Mise.bin("deno"), args: ["run", "main.ts"] })
  expect(plannedArgv(command)).toEqual([expect.stringContaining("deno"), "run", "main.ts"])
})

tool("GitHub Actions", ["S.Github.Workflow", "S.Github.CiGen"], () => {
  const workflow = S.Github.Workflow({ name: "CI", on: { push: { branches: ["main"] } }, run: [example.test] })
  const generate = S.Github.CiGen({ workflows: [workflow] })
  expect(metadata(workflow).dependencies).toContain(example.test)
  expect(metadata(generate).dependencies).toContain(workflow)
})

tool("Docker", ["S.Docker.Serve"], () => {
  const service = {
    image: "postgres:18",
    ports: { postgres: 5432 },
    readiness: { exec: ["pg_isready"], timeout: "30s" }
  } as const
  expect(metadata(S.Docker.Serve(service))).toMatchObject({ kinds: ["run"], attrs: service })
})

it("Nix", () => {
  // The guide links Nix from its own table of contents, outside the homepage's tool grid.
  const section = guide.split(/^## Nix$/m)[1]?.split(/^## /m)[0]
  for (const api of ["S.Nix.Environment", "S.Nix.DevShell", "S.CiToolchain.Nix"]) {
    expect(section).toContain("`" + api + "`")
  }
  const files = { flake: S.file("//flake.nix"), lock: S.file("//flake.lock") }
  const shell = S.Nix.DevShell(files)
  expect(S.Workspace("tools", { ...workspace, toolchains: [shell] }).toolchains).toContain(shell)
  const environment = S.Nix.Environment({ ...files, attr: "ci" })
  const job = S.CiToolchain.Nix({ environment })
  expect(S.CiToolchain.Needs({ nix: job }).nix).toEqual(job)
  expect(S.Nix.environmentInputs(job.environment)).toEqual([files.flake, files.lock])
  expect(S.Nix.developArguments(job.environment)).toEqual([".#ci"])
})

tool("Changesets", ["S.Changesets.Version"], () => {
  const config = S.file(".changeset/config.json")
  const changes = S.glob(".changeset/*.md")
  const version = S.Changesets.Version({ config, data: [changes], changes: ["package.json", "CHANGELOG.md"] })
  expect(metadata(version).inputs).toEqual(expect.arrayContaining([config, changes]))
  expect(metadata(version).kinds).toEqual(expect.arrayContaining(["run", "lint"]))
})

tool("JSR", ["S.JsrPublish", "dryRun: true"], () => {
  const publish = S.JsrPublish({
    packageManager,
    config: S.file("jsr.json"),
    sources,
    package: "@scope/name",
    cliVersion: "0.13.4",
    allowDirty: false,
    dryRun: true
  })
  expect(plannedArgv(publish)).toEqual(["pnpm", "dlx", "jsr@0.13.4", "publish", "--dry-run"])
})

for (const engine of ["claude", "codex"] as const) {
  tool(engine === "claude" ? "Claude Code" : "Codex", [
    "S.LlmLint",
    `engine: "${engine}"`,
    ...(engine === "claude" ? ["S.gitDiff(\"origin/main\")", "include"] : ["failOn"])
  ], () => {
    const include = [S.glob("//src/**/*.ts")]
    const review = S.LlmLint({
      changes: S.gitDiff("origin/main"),
      include,
      context: [],
      engine,
      model: "fixture",
      prompt: "Review these changes.",
      rubric: "Check public exports.",
      failOn: "error",
      batchSize: 1
    })
    expect(plannedCalls(review)).toMatchObject([{
      action: "smithers-build/llm-review",
      payload: { base: "origin/main", include, engine, scope: "changed", failOn: "error" }
    }])
  })
}
