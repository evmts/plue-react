import { readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { libraryPackages, repoRoot } from "../scripts/workspace-packages.mjs"

/** Read declared packages even when an ancestor has no manifest or a package has no test config. */
export const readWorkspaceInventory = (root = repoRoot) => {
  const packagesDir = join(root, "packages")
  const isFile = (path: string) => {
    try {
      return statSync(path).isFile()
    } catch {
      return false
    }
  }
  const manifests = libraryPackages(root).map(({ dir, manifestPath, manifest }) => ({
    name: dir.slice("packages/".length),
    path: manifestPath,
    manifest: manifest as {
      readonly name?: string
      readonly private?: boolean
      readonly smthrs?: { readonly group?: unknown }
    }
  }))
  // One carve-out, named rather than derived: the private UI kits use
  // Bun tests and have no Vitest config or publication exports. They
  // remain unpublished, so no public surface escapes the gate.
  //
  // This is a smaller universe, not a smaller assertion: every other package
  // under `packages/` is still derived, so a new config-less package is still
  // visible to every assertion below.
  // 04f89c41 split the heavy code views and terminal frame from the Bun UI kit.
  // 400de336 moved the framework-free styles into `@smthrs/ui-css`, a fifth
  // private kit on the same Bun suite and 100% `bunfig.toml` gate.
  const zeroXUiKits = new Set([
    "smithers/ui",
    "smithers/ui/ui-styleguide",
    "smithers/ui/repo-view",
    "smithers/ui/terminal-frame",
    "smithers/ui/ui-css"
  ])
  // The hosted cache Worker, offline agent regression suite and operator-run
  // SWE-bench eval are private tooling. Keep them in manifests for containment.
  const nestedNonLibraries = new Set([
    "smithers/build/infra",
    "smithers/agent/regression",
    "smithers/agent/harness/benchmarks/swebench"
  ])
  // A carve-out for the private contract package.
  // `@smthrs/rpc` is runtime-free zod schemas and route constants imported by
  // `apps/mvp`, `apps/tui` and other workspace packages; it runs its tests beside its sources,
  // ships no `src/index.ts` barrel and no publication exports, and is never
  // published. It is named rather than derived for the same reason the UI kits
  // are: a smaller universe, not a smaller assertion.
  const bunTestedContracts = new Set(["rpc"])
  const packages = manifests.map(({ name }) => name)
    .filter((name) => !zeroXUiKits.has(name))
    .filter((name) => !nestedNonLibraries.has(name))
    .filter((name) => !bunTestedContracts.has(name))
  const configs = packages.map((name) => {
    const path = join(packagesDir, name, "vitest.config.ts")
    return {
      name,
      path,
      source: isFile(path) ? readFileSync(path, "utf8") : ""
    }
  })

  return { packagesDir, manifests, packages, configs }
}
