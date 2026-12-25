/**
 * One dependency change each, with the answer decided beforehand: would
 * different code run for this flow than the code a person approved?
 */

import { change, npmLock, packages, type Packages, pnpmLock } from "./project.ts"

type Files = Readonly<Record<string, string>>

export interface Scenario {
  readonly name: string
  readonly kind: "representative" | "adverse"
  readonly before: Files
  readonly after: Files
  /** The flows whose code changed. Their approval must not stand; every other must. */
  readonly changed: ReadonlyArray<"nightly" | "report">
  /** Where the project sits below the directory holding the lockfile. */
  readonly nested?: string
}

const pnpm = (installed: Packages, options?: Parameters<typeof pnpmLock>[1]): Files => ({
  "pnpm-lock.yaml": pnpmLock(installed, options)
})
const npm = (installed: Packages): Files => ({ "package-lock.json": npmLock(installed) })
const record = (installed: Packages, options?: Parameters<typeof pnpmLock>[1]): Files => ({
  "node_modules/.pnpm/lock.yaml": pnpmLock(installed, options)
})
const both = ["nightly", "report"] as const
const bumped = (name: string, version: string) => change(packages, name, { version })
const start = pnpm(packages)

export const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "a linter is bumped",
    kind: "representative",
    before: start,
    after: pnpm(bumped("lint-kit", "10.0.0")),
    changed: []
  },
  {
    name: "the app's UI framework is bumped",
    kind: "representative",
    before: start,
    after: pnpm(bumped("page-kit", "19.4.0")),
    changed: []
  },
  {
    name: "a package only the app loads is refreshed",
    kind: "representative",
    before: start,
    after: pnpm(bumped("paint-kit", "0.27.1")),
    changed: []
  },
  {
    name: "yaml is bumped, which one flow loads",
    kind: "representative",
    before: start,
    after: pnpm(bumped("yaml", "2.9.2")),
    changed: ["report"]
  },
  {
    name: "effect is bumped",
    kind: "representative",
    before: start,
    after: pnpm(bumped("effect", "4.1.2")),
    changed: both
  },
  {
    name: "a package deep below effect is bumped",
    kind: "representative",
    before: start,
    after: pnpm(bumped("deep-kit", "2.0.1")),
    changed: both
  },
  {
    name: "a dependency of the host CLI is bumped",
    kind: "representative",
    before: start,
    after: pnpm(bumped("terminal-kit", "3.2.0")),
    changed: both
  },
  {
    name: "npm: the linter is bumped",
    kind: "representative",
    before: npm(packages),
    after: npm(bumped("lint-kit", "10.0.0")),
    changed: []
  },
  {
    name: "npm: a package deep below effect is bumped",
    kind: "representative",
    before: npm(packages),
    after: npm(bumped("deep-kit", "2.0.1")),
    changed: both
  },
  {
    name: "only the typed version ranges change",
    kind: "adverse",
    before: start,
    after: pnpm(packages, { range: "^" }),
    changed: []
  },
  {
    name: "the registry deprecates effect, same bytes",
    kind: "adverse",
    before: start,
    after: pnpm(change(packages, "effect", { deprecated: "please upgrade" })),
    changed: []
  },
  {
    name: "effect keeps its version but not its bytes",
    kind: "adverse",
    before: start,
    after: pnpm(change(packages, "effect", { bytes: "republished" })),
    changed: both
  },
  {
    name: "yaml is patched locally",
    kind: "adverse",
    before: start,
    after: pnpm(change(packages, "yaml", { patch: "ab12cd34" })),
    changed: ["report"]
  },
  {
    name: "deep-kit starts to load terminal-kit",
    kind: "adverse",
    before: start,
    after: pnpm(change(packages, "deep-kit", { dependencies: ["effect", "terminal-kit"] })),
    changed: both
  },
  {
    name: "another platform's binary changes",
    kind: "adverse",
    before: start,
    after: pnpm(bumped("deep-kit-mac", "2.0.1")),
    changed: both
  },
  {
    name: "a pulled lockfile is not installed yet",
    kind: "adverse",
    before: { ...start, ...record(packages) },
    after: { ...pnpm(bumped("effect", "4.1.2")), ...record(packages) },
    changed: []
  },
  {
    name: "a pulled lockfile is installed after approval",
    kind: "adverse",
    before: { ...pnpm(bumped("effect", "4.1.2")), ...record(packages) },
    after: { ...pnpm(bumped("effect", "4.1.2")), ...record(bumped("effect", "4.1.2")) },
    changed: both
  },
  {
    name: "a lockfile above the project, effect bumped",
    kind: "adverse",
    nested: "apps/web",
    before: pnpm(packages, { importer: "apps/web" }),
    after: pnpm(bumped("effect", "4.1.2"), { importer: "apps/web" }),
    changed: both
  },
  {
    name: "a lockfile above the project, linter bumped",
    kind: "adverse",
    nested: "apps/web",
    before: pnpm(packages, { importer: "apps/web" }),
    after: pnpm(bumped("lint-kit", "10.0.0"), { importer: "apps/web" }),
    changed: []
  },
  {
    name: "Yarn, which the reader does not model, linter bumped",
    kind: "adverse",
    before: { "yarn.lock": "lint-kit@9.39.5:\n" },
    after: { "yarn.lock": "lint-kit@10.0.0:\n" },
    changed: []
  }
]
