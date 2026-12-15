/**
 * Portable, declaration-only input to the Nix backend.
 *
 * @since 1.0.0
 */

import * as Input from "@smthrs/targets/Input"
import * as Nix from "@smthrs/targets/Nix"
import * as PackageManager from "@smthrs/targets/PackageManager"
import * as SafeFs from "@smthrs/targets/SafeFs"
import * as Target from "@smthrs/targets/Target"
import * as Data from "effect/Data"
import { z } from "incur"
import { createHash, randomUUID } from "node:crypto"
import * as Fs from "node:fs/promises"
import * as Path from "node:path"
import type { PackageIndex } from "./PackageIndex.ts"

class NixExportError extends Data.TaggedError("smithers-build/NixExportError")<{ readonly message: string }> {}

const install = z.object({
  lockfilePath: z.literal("pnpm-lock.yaml"),
  lockfile: z.null(),
  manifest: z.null(),
  workspace: z.null(),
  workspaceManifest: z.null()
}).strict()

const inputs = {
  data: z.array(z.unknown()).optional(),
  outDirs: z.array(z.string()).optional(),
  outFiles: z.array(z.string()).optional()
}
const action = z.union([
  z.object({ ...inputs, shell: z.string() }).strict(),
  z.object({
    ...inputs,
    bin: z.object({ _tag: z.literal("PackageManagerBin") }),
    args: z.array(z.string()).default([])
  }).strict()
])

const manifest = z.object({ packageManager: z.string().regex(/^pnpm@\d+\.\d+\.\d+$/) })

const pathOf = (value: string) => {
  const path = Input.resolvePath("", value)
  if (!path || path.split("/").some((part) => ["", ".", "..", ".git", "node_modules"].includes(part))) {
    throw new NixExportError({ message: `Invalid Nix input or output path: ${value}` })
  }
  return path
}

const text = async (root: string, path: string) => {
  const content = await SafeFs.readText(Path.join(root, path), { root, limit: SafeFs.maximumTextBytes })
  if (content === undefined) throw new NixExportError({ message: `Missing ${path}` })
  return content
}

/** Compile the loaded graph before tool resolution, cache lookup or execution.
 * @category planning
 * @since 1.0.0
 */
export const plan = async (index: PackageIndex) => {
  const root = index.root
  const manager = index.workspace.packageManager
  const usesPnpm = PackageManager.isPnpmDeclaration(manager)
  const targets: Record<string, unknown> = {}
  let pnpm: { version: string; lockHash: string; registry: Record<string, string> } | undefined
  let needsPnpm = false
  for (const { label, packagePath, target } of index.targets()) {
    if (packagePath !== "") {
      throw new NixExportError({ message: `${label}: only root packages are supported by nix export` })
    }
    const metadata = Target.metadata(target)
    if (metadata.target === "Filegroup") continue
    const inputs = new Set<string>()
    const deps = new Set<string>()
    const seen = new Set<Target.AnyTarget>()
    let installed = false
    const visit = async (current: Target.AnyTarget) => {
      if (seen.has(current)) return
      seen.add(current)
      const rule = Target.metadata(current)
      if (rule.dependencySelectors.length) {
        throw new NixExportError({ message: `${label}: unsupported dependency selector` })
      }
      for (const dep of rule.dependencies) {
        if (Target.metadata(dep).target === "Filegroup") await visit(dep)
        else {
          const name = index.labelOf(dep)
          if (!name) throw new NixExportError({ message: `${label}: give each build dependency a public target label` })
          deps.add(name)
          if (Target.metadata(dep).target === "Install") installed = true
        }
      }
      for (const item of rule.inputs) {
        switch (item._tag) {
          case "File":
            if (
              [".gitignore", ".npmignore"].includes(item.path) &&
              !await SafeFs.resolveFile(Path.join(root, item.path), { root })
            ) break
            inputs.add(pathOf(item.path))
            break
          case "Glob":
            for (const file of await Input.expandGlob(root, "", item)) inputs.add(pathOf(file))
            break
          case "NodeModules":
            if (item.path !== "." || !installed) {
              throw new NixExportError({ message: `${label}: include S.Pnpm.Install() in data` })
            }
            break
          default:
            throw new NixExportError({ message: `${label}: cannot export ${item._tag} inputs` })
        }
      }
    }
    if (metadata.target === "Install") {
      if (!usesPnpm || !install.safeParse(metadata.attrs).success) {
        throw new NixExportError({ message: `${label}: expected S.Pnpm.Install() with a checked-in pnpm-lock.yaml` })
      }
      for (const file of [".npmrc", ".pnpmfile.mjs", ".pnpmfile.cjs"]) {
        if (await SafeFs.resolveFile(Path.join(root, file), { root })) {
          throw new NixExportError({ message: `${label}: unsupported ${file}` })
        }
      }
      const lock = await text(root, "pnpm-lock.yaml")
      const { packageManager } = manifest.parse(JSON.parse(await text(root, "package.json")))
      if (pnpm) throw new NixExportError({ message: "Expected a single root pnpm install" })
      pnpm = {
        version: packageManager.slice(5),
        lockHash: createHash("sha256").update(lock).digest("hex"),
        registry: Nix.pnpmRegistry(lock)
      }
      inputs.add("package.json")
      inputs.add("pnpm-lock.yaml")
      if (await SafeFs.resolveFile(Path.join(root, "pnpm-workspace.yaml"), { root })) inputs.add("pnpm-workspace.yaml")
      targets[label] = { kind: "install", inputs: [...inputs] }
      continue
    }
    if (metadata.target !== "Shell.Build" && metadata.target !== "Shell.Test") {
      throw new NixExportError({ message: `${label}: unsupported Nix rule ${metadata.target}` })
    }
    const parsed = action.safeParse(metadata.attrs)
    if (!parsed.success) {
      throw new NixExportError({ message: `${label}: unsupported Nix action: ${parsed.error.message}` })
    }
    const attrs = parsed.data
    await visit(target)
    if ("bin" in attrs) needsPnpm = true
    targets[label] = {
      kind: metadata.target === "Shell.Test" ? "test" : "build",
      inputs: [...inputs].sort(),
      deps: [...deps].sort(),
      argv: "shell" in attrs ? ["sh", "-c", attrs.shell] : ["pnpm", ...attrs.args],
      directories: (attrs.outDirs ?? []).map(pathOf),
      files: (attrs.outFiles ?? []).map(pathOf)
    }
  }
  if (needsPnpm && !pnpm) throw new NixExportError({ message: "Include S.Pnpm.Install() in the package targets" })
  return { version: 1, pnpm, targets }
}

/** Atomically update the graph, or compare without writing for CI.
 * @category commands
 * @since 1.0.0
 */
export const exportGraph = async (index: PackageIndex, check: boolean) => {
  const graph = await plan(index)
  const bytes = JSON.stringify(graph, null, 2) + "\n"
  const path = ".smithers/nix.json"
  const file = Path.join(index.root, path)
  const directory = Path.dirname(file)
  if (check) {
    if (await SafeFs.readText(file, { root: index.root, limit: SafeFs.maximumTextBytes }) !== bytes) {
      throw new NixExportError({ message: `${path} is missing or stale. Run smithers nix export` })
    }
  } else {
    await Fs.mkdir(directory, { recursive: true })
    if ((await Fs.lstat(directory)).isSymbolicLink()) {
      throw new NixExportError({ message: "Refusing a symlinked .smithers directory" })
    }
    const tmp = file + "." + randomUUID()
    try {
      await Fs.writeFile(tmp, bytes, { flag: "wx" })
      await Fs.rename(tmp, file)
    } finally {
      await Fs.rm(tmp, { force: true })
    }
  }
  return { path, check, targets: Object.keys(graph.targets) }
}
