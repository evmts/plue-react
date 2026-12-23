/**
 * Targets that declare `hosts` from real package declarations: the
 * declaration is the same on every host, and the planner decides per host.
 *
 * @since 1.0.0
 */
import * as Fs from "node:fs/promises"
import * as Os from "node:os"
import * as Path from "node:path"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import * as PackageDiscovery from "../src/PackageDiscovery.ts"
import * as PackageExec from "../src/PackageExec.ts"
import { PackageIndex } from "../src/PackageIndex.ts"
import * as PackageLoader from "../src/PackageLoader.ts"
import * as TargetIndex from "../src/TargetIndex.ts"
import { serve } from "./helpers/ServeCli.ts"

let root: string
let index: PackageIndex

beforeAll(async () => {
  root = await Fs.realpath(await Fs.mkdtemp(Path.join(Os.tmpdir(), "smthrs-platform-selection-")))
  await Fs.writeFile(
    Path.join(root, "WORKSPACE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
const packageJson = S.file("//package.json")
export const Workspace = S.Workspace("fixture", {
  repository: "git+https://example.invalid/fixture.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=26.4.0" }),
  packageManager: S.PackageManager.Pnpm({ manifest: packageJson, lockfile: S.file("//pnpm-lock.yaml") }),
  nodeModules: S.Npm.NodeModules({ packageJson })
})
`
  )
  await Fs.writeFile(
    Path.join(root, "package.json"),
    JSON.stringify({ name: "platform-selection-fixture", private: true, packageManager: "pnpm@11.25.0" })
  )
  await Fs.writeFile(Path.join(root, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n")
  await Fs.mkdir(Path.join(root, "packages/a"), { recursive: true })
  await Fs.writeFile(
    Path.join(root, "packages/a/PACKAGE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  unit: S.Shell.Test({ shell: "true" }),
  linuxOnly: S.Shell.Test({ shell: "true", hosts: ["linux"] })
} })
`
  )
  await Fs.mkdir(Path.join(root, "foreign"))
  const other = process.platform === "linux" ? "darwin" : "linux"
  await Fs.writeFile(
    Path.join(root, "foreign/PACKAGE.ts"),
    `import { Smithers as S } from "@smthrs/targets"
export const Package = S.Package({ targets: {
  foreign: S.Shell.Test({ shell: "true", hosts: ["${other}"] })
} })
`
  )
  index = PackageIndex.make(await PackageLoader.load(await PackageDiscovery.discover(root)))
})

afterAll(async () => {
  if (root !== undefined) await Fs.rm(root, { recursive: true, force: true })
})

const plan = (pattern: string, platform: NodeJS.Platform): Promise<PackageExec.PackagePlan> =>
  PackageExec.plan({ index, cacheDirectory: ".flows", verb: "test", patterns: [pattern], plan: true, platform })

describe("declared platforms", () => {
  it("selects the requested inventory host only for plans, with comparable local keys", async () => {
    for (const verb of ["test", "ci"]) {
      const args = [verb, "//packages/a:*", "--plan", "--json"]
      const linux = await serve(root, args, { planHost: "linux" })
      const mac = await serve(root, args, { planHost: "darwin" })
      for (const result of [linux, mac]) expect(result.exitCode, result.output + result.logs).toBe(0)
      expect(JSON.parse(linux.output).roots).toContain("//packages/a:linuxOnly")
      expect(JSON.parse(mac.output).roots).toEqual(["//packages/a:unit"])
      const key = (output: string) => {
        const unit = JSON.parse(output).targets.find((row: { label: string }) => row.label === "//packages/a:unit")
        return unit.key ?? unit.keyPreview
      }
      expect(key(mac.output)).toBeTruthy()
      expect(key(linux.output)).toEqual(key(mac.output))
    }
    const other = process.platform === "linux" ? "darwin" : "linux"
    const execution = await serve(root, ["test", "//foreign:foreign"], { planHost: other })
    expect(execution.exitCode).not.toBe(0)
    expect(execution.output + execution.logs).toContain("runs only on " + other)
  })

  it("applies host filtering to nonrecursive package wildcards", async () => {
    expect((await plan("//packages/a:*", "linux")).roots).toContain("//packages/a:linuxOnly")
    expect((await plan("//packages/a:*", "darwin")).roots).toEqual(["//packages/a:unit"])
  })
  it("records the constraint in the index, not the host's answer", async () => {
    const listing = await TargetIndex.build(index, "//...", {})
    expect(listing.targets.find((row) => row.label === "//packages/a:linuxOnly")?.hosts).toEqual(["linux"])
    expect(listing.targets.find((row) => row.label === "//packages/a:unit")).not.toHaveProperty("hosts")
  })

  it("keeps the target in a wildcard selection on a declared platform", async () => {
    expect((await plan("//packages/a:unit", "linux")).roots).toEqual(["//packages/a:unit"])
    expect((await plan("//packages/...", "linux")).roots).toContain("//packages/a:linuxOnly")
  })

  it("omits the target from a wildcard selection on any other platform", async () => {
    const roots = (await plan("//packages/...", "darwin")).roots
    expect(roots).toEqual(["//packages/a:unit"])
  })

  it("refuses the target by name on any other platform", async () => {
    await expect(plan("//packages/a:linuxOnly", "darwin")).rejects.toThrow(
      "//packages/a:linuxOnly runs only on linux; this host is darwin"
    )
  })

  it("omits an explicitly named other-host target when skipOtherHosts is set", async () => {
    const skipped = await PackageExec.plan({
      index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//packages/a:linuxOnly", "//packages/a:unit"],
      plan: true,
      platform: "darwin",
      skipOtherHosts: true
    })
    expect(skipped.roots).toEqual(["//packages/a:unit"])
    const kept = await PackageExec.plan({
      index,
      cacheDirectory: ".flows",
      verb: "test",
      patterns: ["//packages/a:linuxOnly", "//packages/a:unit"],
      plan: true,
      platform: "linux",
      skipOtherHosts: true
    })
    expect(kept.roots).toEqual(["//packages/a:linuxOnly", "//packages/a:unit"])
  })
})
