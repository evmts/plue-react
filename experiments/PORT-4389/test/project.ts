/** Small real projects: flows the original can load, and lockfiles to change under them. */

import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

export interface Package {
  readonly version: string
  /** Stands for the tarball's bytes. */
  readonly bytes?: string
  readonly dependencies?: ReadonlyArray<string>
  readonly optionalDependencies?: ReadonlyArray<string>
  readonly deprecated?: string
  readonly patch?: string
}
export type Packages = Readonly<Record<string, Package>>

/**
 * What the test project installs. `yaml` is loaded by one flow only, and
 * `page-kit` and `lint-kit` stand for the application around the flows.
 */
export const packages: Packages = {
  "@smthrs/cli": { version: "1.0.0-rc.29", dependencies: ["effect", "terminal-kit"] },
  "@smthrs/core": { version: "1.0.0-rc.29", dependencies: ["effect"] },
  "@smthrs/flow": { version: "1.0.0-rc.29", dependencies: ["@smthrs/core", "effect"] },
  effect: { version: "4.1.1", dependencies: ["deep-kit"] },
  // A cycle, as real dependency graphs have.
  "deep-kit": { version: "2.0.0", dependencies: ["effect"], optionalDependencies: ["deep-kit-mac"] },
  "deep-kit-mac": { version: "2.0.0" },
  yaml: { version: "2.9.1" },
  "terminal-kit": { version: "3.1.0" },
  "page-kit": { version: "19.3.1", dependencies: ["paint-kit"] },
  "paint-kit": { version: "0.27.0" },
  "lint-kit": { version: "9.39.5" }
}
const direct = ["@smthrs/cli", "@smthrs/core", "@smthrs/flow", "effect", "yaml", "page-kit", "lint-kit"]

export const change = (from: Packages, name: string, edit: Partial<Package>): Packages => ({
  ...from,
  [name]: { ...from[name]!, ...edit }
})

const quote = (key: string): string => (key.startsWith("@") ? `'${key}'` : key)
const bytes = (name: string, { bytes = "published", version }: Package): string =>
  `sha512-${name}-${version}-${bytes}==`

/** Writes the project's lockfile as pnpm 9 and later does. */
export const pnpmLock = (
  installed: Packages,
  options: { readonly importer?: string; readonly range?: string; readonly skip?: ReadonlyArray<string> } = {}
): string => {
  const names = Object.keys(installed)
    .filter((name) => !(options.skip ?? []).includes(name))
    .sort()
  const at = (name: string) => {
    const { patch, version } = installed[name]!
    return patch === undefined ? version : `${version}(patch_hash=${patch})`
  }
  const group = (key: string, found: ReadonlyArray<string> | undefined) =>
    found === undefined ? [] : [`    ${key}:`, ...found.map((name) => `      ${quote(name)}: ${at(name)}`)]
  return [
    "lockfileVersion: '9.0'",
    "",
    "settings:",
    "  autoInstallPeers: true",
    "",
    "importers:",
    "",
    `  ${options.importer ?? "."}:`,
    "    dependencies:",
    ...direct.flatMap((name) => [
      `      ${quote(name)}:`,
      `        specifier: ${options.range ?? ""}${installed[name]!.version}`,
      `        version: ${at(name)}`
    ]),
    "",
    "packages:",
    ...names.flatMap((name) => [
      "",
      `  ${quote(`${name}@${installed[name]!.version}`)}:`,
      `    resolution: {integrity: ${bytes(name, installed[name]!)}}`,
      ...(installed[name]!.deprecated === undefined ? [] : [`    deprecated: ${installed[name]!.deprecated}`])
    ]),
    "",
    "snapshots:",
    ...names.flatMap((name) => {
      const { dependencies, optionalDependencies } = installed[name]!
      const key = `  ${quote(`${name}@${at(name)}`)}:`
      return dependencies === undefined && optionalDependencies === undefined
        ? ["", `${key} {}`]
        : ["", key, ...group("dependencies", dependencies), ...group("optionalDependencies", optionalDependencies)]
    }),
    ""
  ].join("\n")
}

/** The same project as npm writes it, every package hoisted to the top. */
export const npmLock = (installed: Packages): string => {
  const ranges = (names: ReadonlyArray<string> = []) =>
    names.length === 0 ? undefined : Object.fromEntries(names.map((name) => [name, `^${installed[name]!.version}`]))
  return JSON.stringify(
    {
      name: "project",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": { name: "project", dependencies: ranges(direct) },
        ...Object.fromEntries(
          Object.entries(installed).map(([name, found]) => [
            `node_modules/${name}`,
            {
              version: found.version,
              resolved: `https://registry.example/${name}/-/${found.version}.tgz`,
              integrity: bytes(name, found),
              deprecated: found.deprecated,
              dependencies: ranges(found.dependencies),
              optionalDependencies: ranges(found.optionalDependencies)
            }
          ])
        )
      }
    },
    null,
    2
  )
}

const flow = (name: string, imports: string) =>
  `import { Annotations } from "@smthrs/core"
import { Flow } from "@smthrs/flow"
import { Schema } from "effect"
import { priority } from "./helper.ts"
${imports}
export default Flow.make("${name}", {
  description: "Reports the helper it was approved with",
  capabilities: [],
  effects: { reads: [], writes: [], mode: "hermetic", onConflict: "serialize", tier: "sealed" },
  payload: {},
  success: Schema.Unknown,
  body: () => undefined as never
}).annotate(Annotations.Priority, priority)
`

export const write = async (root: string, files: Readonly<Record<string, string>>): Promise<void> => {
  for (const [name, contents] of Object.entries(files)) {
    await mkdir(dirname(join(root, name)), { recursive: true })
    await writeFile(join(root, name), contents)
  }
}

/** `nightly` loads Effect and the flow core. `report` also loads `yaml`. */
export const project = async (modules: string, files: Readonly<Record<string, string>>, nested = "") => {
  const top = await mkdtemp(join(tmpdir(), "port-4389-"))
  const root = join(top, nested)
  await write(root, {
    "package.json": JSON.stringify({ name: "project", private: true, type: "module" }),
    ".smithers/flows/nightly/flow.ts": flow("nightly", ""),
    ".smithers/flows/nightly/helper.ts": "export const priority: number = 7\n",
    ".smithers/flows/report/flow.ts": flow("report", `import { parse } from "yaml"\nexport const parser = parse`),
    ".smithers/flows/report/helper.ts": "export const priority: number = 7\n"
  })
  await write(top, files)
  // A real directory, so a scenario can add the installer's record to it.
  await mkdir(join(root, "node_modules"), { recursive: true })
  for (const name of ["@smthrs", "effect", "yaml"]) {
    await symlink(join(modules, name), join(root, "node_modules", name), "dir")
  }
  return { top, root }
}
