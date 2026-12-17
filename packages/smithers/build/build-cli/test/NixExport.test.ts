import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { serve } from "./helpers/ServeCli.ts"

let root: string
const graph = () => join(root, ".smithers/nix.json")
const write = (path: string, data: string) => writeFile(join(root, path), data)
const declare = (body: string) =>
  write(
    "PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
${body}`
  )
const run = (...flags: Array<string>) => serve(root, ["nix", "export", ...flags])

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "smithers-nix-"))
  await write(
    "WORKSPACE.ts",
    `import { Smithers as S } from "@smthrs/targets"

const manifest = S.file("//package.json")
export const Workspace = S.Workspace("whatsabi", {
  repository: "git+https://github.com/shazow/whatsabi.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=20.19.0" }),
  packageManager: S.PackageManager.Pnpm({ manifest, lockfile: S.file("//pnpm-lock.yaml") }),
  nodeModules: S.Npm.NodeModules({ packageJson: manifest }),
  host: S.Host({ bins: [] })
})
`
  )
  await write("package.json", JSON.stringify({ name: "example", packageManager: "pnpm@11.22.0" }))
  await write("pnpm-lock.yaml", "lockfileVersion: '9.0'\nimporters: { .: {} }\n")
})
afterEach(() => rm(root, { recursive: true, force: true }))

it("exports declared inputs without installing or resolving host tools and keeps globs live across additions", async () => {
  await declare(`
const deps = S.Pnpm.Install()
const src = S.Filegroup({ srcs: S.glob(["*.txt", "!ignored.txt"]) })
const esm = S.Pnpm.Build({ script: "build:esm", data: [deps, src], outDirs: ["lib.esm"] })
const pack = S.Pnpm.Pack({ data: [esm] })
export const Package = S.Package({ targets: { deps, esm, pack } })`)
  await write("input.txt", "one")
  await write("ignored.txt", "ignored")
  expect((await run("--check")).exitCode).toBe(1)
  const result = await run()
  expect(result.exitCode, result.output).toBe(0)
  const bytes = await readFile(graph(), "utf8")
  expect(bytes).not.toContain(root)
  const data = JSON.parse(bytes)
  expect(data.pnpm.version).toBe("11.22.0")
  expect(data.targets["//:esm"]).toMatchObject({
    inputs: ["package.json"],
    globs: [{ include: "[^/]*\\.txt", exclude: ["ignored\\.txt"] }, { include: "pnpm-workspace\\.yaml", exclude: [] }],
    deps: ["//:deps"],
    directories: ["lib.esm"],
    argv: ["pnpm", "run", "build:esm"]
  })
  expect(data.targets["//:pack"].deps).toEqual(["//:esm"])
  await write("input.txt", "two")
  expect((await run("--check")).exitCode).toBe(0)
  await write("added.txt", "three")
  expect((await run("--check")).exitCode).toBe(0)
  await write("PACKAGE.ts", (await readFile(join(root, "PACKAGE.ts"), "utf8")) + "\n// changed declaration")
  expect((await run("--check")).exitCode).toBe(1)
  expect(await readFile(graph(), "utf8")).toBe(bytes)
})

it("refuses unsupported capabilities instead of quietly dropping them", async () => {
  await declare(`export const Package = S.Package({ targets: {
    online: S.Shell.Test({ shell: "true", sandbox: { network: true } })
  } })`)
  expect((await run()).output).toContain("unsupported Nix action")
})

it("does not write through a symlinked graph directory", async () => {
  await declare(`export const Package = S.Package({ targets: { unit: S.Shell.Test({ shell: "true" }) } })`)
  await symlink(root, join(root, ".smithers"))
  expect((await run()).exitCode).toBe(1)
  await expect(readFile(join(root, "nix.json"))).rejects.toMatchObject({ code: "ENOENT" })
})

it("refuses inputs without an explicit portable producer", async () => {
  await declare(`const src = S.Shell.Build({ shell: "true", outFiles: ["x"] })
export const Package = S.Package({ targets: { check: S.Shell.Test({ shell: "true", data: [src] }) } })`)
  expect((await run()).output).toContain("public target label")
})

it("refuses undeclared local registry configuration", async () => {
  await declare(`export const Package = S.Package({ targets: { deps: S.Pnpm.Install() } })`)
  await write(".npmrc", "color=false")
  expect((await run()).output).toContain("unsupported .npmrc")
})

it("flattens shared groups once and includes workspace policy and shell outputs", async () => {
  await write("pnpm-workspace.yaml", "minimumReleaseAge: 60\n")
  await write("a.txt", "a")
  await declare(`
const deps = S.Pnpm.Install()
const src = S.Filegroup({ srcs: [S.file("a.txt")] })
const group = S.Filegroup({ srcs: [src] })
const build = S.Shell.Build({ shell: "cp a.txt b.txt", data: [src, group], outFiles: ["b.txt"] })
export const Package = S.Package({ targets: { deps, src, build } })`)
  const result = await run()
  expect(result.exitCode, result.output).toBe(0)
  const { targets } = JSON.parse(await readFile(graph(), "utf8"))
  expect(targets["//:src"]).toBeUndefined()
  expect(targets["//:deps"].inputs).toContain("pnpm-workspace.yaml")
  expect(targets["//:build"]).toMatchObject({
    inputs: ["a.txt"],
    files: ["b.txt"],
    argv: ["sh", "-c", "cp a.txt b.txt"]
  })
})

it.each([
  ["S.Shell.Test({ shell: \"true\", data: [S.link(\"link\")] })", "cannot export Link"],
  ["S.Shell.Test({ shell: \"true\", data: [S.nodeModules(\".\")] })", "include S.Pnpm.Install"],
  ["S.Shell.Test({ shell: \"true\", data: [S.Target.subtree(\"//...\", \"x\")] })", "unsupported dependency selector"],
  ["S.Shell.Build({ shell: \"true\", outFiles: [\".git/obj\"] })", "Invalid Nix input or output path"],
  ["S.Install({ lockfilePath: \"other.yaml\" })", "expected S.Pnpm.Install"],
  ["S.Shell.Run({ shell: \"true\" })", "unsupported Nix rule"],
  ["S.Shell.Test({ bin: S.PackageManager.bin })", "Include S.Pnpm.Install"],
  ["S.Pnpm.Install(), second: S.Pnpm.Install()", "single root pnpm install"]
])("refuses non-portable target %s", async (target, reason) => {
  await declare(`export const Package = S.Package({ targets: { x: ${target} } })`)
  const result = await run()
  expect(result.output).toContain(reason)
  expect(result.exitCode).toBe(1)
})

it("requires the actual lockfile", async () => {
  await declare("export const Package = S.Package({ targets: { deps: S.Pnpm.Install() } })")
  await rm(join(root, "pnpm-lock.yaml"))
  expect((await run()).output).toContain("Missing pnpm-lock.yaml")
})

it("rejects nested package targets rather than resolving inputs against the wrong root", async () => {
  await declare("export const Package = S.Package({ targets: {} })")
  await mkdir(join(root, "child"))
  await write(
    "child/PACKAGE.ts",
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: { x: S.Shell.Test({ shell: "true" }) } })`
  )
  expect((await run()).output).toContain("only root packages")
})

it("exports live nested globs and Corepack tarball integrity", async () => {
  await write("package.json", JSON.stringify({ packageManager: "pnpm@11.22.0+sha512." + "ab".repeat(64) }))
  await declare(`export const Package = S.Package({ targets: {
    deps: S.Pnpm.Install(), test: S.Shell.Test({ shell: "true", data: [S.glob("src/**/*.ts"), S.glob("x?/**")] })
  } })`)
  expect((await run()).exitCode).toBe(0)
  const result = JSON.parse(await readFile(graph(), "utf8"))
  expect(result.pnpm.integrity).toBe("sha512-" + Buffer.alloc(64, 171).toString("base64"))
  const include = new RegExp("^" + result.targets["//:test"].globs[0].include + "$")
  expect(["src/x.ts", "src/deeper/y.ts", "src/z.js"].filter((path) => include.test(path))).toEqual([
    "src/x.ts",
    "src/deeper/y.ts"
  ])
})

it("rejects globs the Nix reader cannot represent", async () => {
  await declare(
    "export const Package = S.Package({ targets: { test: S.Shell.Test({ shell: \"true\", data: [S.glob(\"a[bc]\")] }) } })"
  )
  expect((await run()).output).toContain("Unsupported Nix glob")
})

it("explains invalid pins and incompatible workspace declarations", async () => {
  await declare("export const Package = S.Package({ targets: { deps: S.Pnpm.Install() } })")
  await write("package.json", "{}")
  expect((await run()).output).toContain("Set packageManager")
  await write("package.json", JSON.stringify({ packageManager: "pnpm@11.22.0" }))
  const workspace = await readFile(join(root, "WORKSPACE.ts"), "utf8")
  await write(
    "WORKSPACE.ts",
    workspace.replace("Pnpm({ manifest", "Pnpm({ workspaces: S.file(\"//other.yaml\"), manifest")
  )
  expect((await run()).output).toContain("root pnpm files")
  await write("WORKSPACE.ts", workspace.replace("Pnpm({ manifest", "Pnpm({ version: \"11.25.0\", manifest"))
  expect((await run()).output).toContain("root pnpm files")
})

it("exports Vitest with the project install, live TypeScript inputs and literal environment", async () => {
  await declare(`const deps = S.Pnpm.Install()
    const offline = S.Vitest({ env: { SKIP_CACHED: "1" } }).provide(deps)
    const unit = S.Vitest({}).provide(deps)
    export const Package = S.Package({ targets: { deps, offline, unit } })`)
  const result = await run()
  expect(result.exitCode, result.output).toBe(0)
  const { targets } = JSON.parse(await readFile(graph(), "utf8"))
  const offline = targets["//:offline"]
  expect(offline).toMatchObject({
    kind: "test",
    vitest: { env: { SKIP_CACHED: "1" } },
    deps: ["//:deps"],
    argv: ["pnpm", "exec", "vitest", "run", "--environment", "node"]
  })
  expect(targets["//:unit"].vitest.env).toEqual({})
  for (const path of ["src/index.ts", "src/__tests__/new.test.ts", "tsconfig.json", "vite.config.ts", "package.json"]) {
    expect(offline.globs.some(({ include }: { include: string }) => new RegExp("^" + include + "$").test(path))).toBe(
      true
    )
  }
})

it.each([
  ["S.Vitest({})", "call .provide(install) with a declared S.Pnpm.Install() target"],
  ["S.Vitest({ sandbox: { network: true } }).provide(deps)", "unsupported Nix Vitest options"],
  ["S.Vitest({ env: { 'a=b': '1' } }).provide(deps)", "unsupported Nix Vitest options"]
])("rejects incomplete or unsupported Nix Vitest options %s", async (options, reason) => {
  await declare(`const deps = S.Pnpm.Install()
    export const Package = S.Package({ targets: { deps, unit: ${options} } })`)
  expect((await run()).output).toContain(reason)
})
