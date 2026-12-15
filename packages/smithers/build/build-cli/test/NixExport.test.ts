import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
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

it("exports declared inputs without installing or resolving host tools and detects stale glob membership", async () => {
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
    inputs: ["input.txt", "package.json"],
    deps: ["//:deps"],
    directories: ["lib.esm"],
    argv: ["pnpm", "run", "build:esm"]
  })
  expect(data.targets["//:pack"].deps).toEqual(["//:esm"])
  await write("input.txt", "two")
  expect((await run("--check")).exitCode).toBe(0)
  await write("added.txt", "three")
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
