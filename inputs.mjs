// The opt-in adapter covers projects with sources and tests under src/,
// root configs, locked pnpm dependencies and Vitest 0.34.5 or 0.34.6.
import { createHash } from "node:crypto"
import { existsSync, readFileSync, realpathSync, readdirSync } from "node:fs"
import { resolve } from "node:path"

export const profile = existsSync(".smithers/affected.json") ? ".smithers/affected.json" : "package.json"
const graph = ".smithers/nix.json"
export const vitestManifest = "node_modules/vitest/package.json"
export const files = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => {
      if (e.isSymbolicLink()) throw Error("Unexpected symbolic link " + resolve(e.parentPath, e.name))
      return e.isFile()
    })
    .map((e) => resolve(e.parentPath, e.name))
    .sort()
export const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex")
export const tree = (paths) => new Map(paths.map((p) => [p, digest(p)]))
export const diff = (before, after) =>
  [...new Set([...before.keys(), ...after.keys()])].filter((path) => before.get(path) !== after.get(path))

// Include source membership in the generation. Edits to existing files can
// reuse the graph. Additions, deletions and configuration changes cannot.
export function fingerprint(includeContents = false) {
  const root = readdirSync(".", { withFileTypes: true })
    .filter((e) => (e.isFile() || e.isSymbolicLink()) && /\.(json|[cm]?[jt]s|ya?ml)$|^\.env|^\.npmrc$/.test(e.name))
    .map((e) => e.name).sort()
  if (!root.includes("pnpm-lock.yaml")) throw Error("Expected a root pnpm-lock.yaml")
  const installed = "node_modules/.pnpm/lock.yaml"
  // The Nix install strips .modules.yaml because it records temporary
  // builder paths. Its immutable store path identifies the installation.
  const store = realpathSync("node_modules")
  const configs = [profile, ...root, "node_modules/typescript/package.json", vitestManifest]
  if (existsSync(graph)) configs.push(graph)
  if (!store.startsWith("/nix/store/")) configs.push("node_modules/.modules.yaml")
  if (existsSync(installed)) configs.push(installed)
  const paths = existsSync("src") ? files("src") : []
  return JSON.stringify([store, [...tree(configs)], includeContents ? [...tree(paths)] : paths])
}

// A target reference uses the same checked-in plan as the flake. Never fall
// back to running every test if a graph or a target is stale.
export function settings() {
  const document = JSON.parse(readFileSync(profile, "utf8"))
  const options = profile === "package.json" ? document.smithers : document
  if (options.vitest === undefined) return options
  const stale = (reason) => Error(reason + ". Run nix run .#export or smithers nix export")
  if (!existsSync(graph)) throw stale("Missing " + graph)
  const plan = JSON.parse(readFileSync(graph, "utf8"))
  for (const file of ["WORKSPACE.ts", "PACKAGE.ts"]) {
    if (!existsSync(file) || plan.declarations?.[file] !== digest(file)) throw stale("Changed " + file)
  }
  if (plan.pnpm?.lockHash !== digest("pnpm-lock.yaml")) throw stale("Changed pnpm-lock.yaml")
  const test = plan.targets?.[options.vitest]?.vitest
  if (!test) throw stale("Expected an exported S.Vitest target " + options.vitest)
  if (["env", "testTimeout", "testNamePattern"].some((key) => key in options))
    throw Error("Set env on S.Vitest and test options in the Vitest config when using a vitest target")
  return { ...options, env: test.env }
}
