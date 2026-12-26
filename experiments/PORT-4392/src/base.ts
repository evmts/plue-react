/**
 * Loads the original `@smthrs/std` in place, never a copy of it.
 *
 * Inside the repository the original is two directories up. From anywhere
 * else, `SMITHERS_BASE` names a checkout with its dependencies installed.
 */
import { existsSync } from "node:fs"
import { createRequire } from "node:module"
import { fileURLToPath, pathToFileURL } from "node:url"

export const repository = process.env["SMITHERS_BASE"] ?? fileURLToPath(new URL("../../../", import.meta.url))
const std = `${repository.replace(/\/$/, "")}/packages/smithers/agent/std`
if (!existsSync(`${std}/package.json`)) {
  throw new Error(`No @smthrs/std at ${std}. Set SMITHERS_BASE to a Smithers checkout with dependencies installed.`)
}
export const require = createRequire(`${std}/package.json`)

const dependency = async (specifier: string) => import(pathToFileURL(require.resolve(specifier)).href)
const source = async (path: string) => import(pathToFileURL(`${std}/src/${path}.ts`).href)

export const effect: typeof import("effect") = await dependency("effect")
export const platform: typeof import("@effect/platform-node") = await dependency("@effect/platform-node")
export const Edit: typeof import("../../../packages/smithers/agent/std/src/Edit.ts") = await source("Edit")
export const Grep: typeof import("../../../packages/smithers/agent/std/src/Grep.ts") = await source("Grep")
export const Glob: typeof import("../../../packages/smithers/agent/std/src/Glob.ts") = await source("Glob")
export const Search: typeof import("../../../packages/smithers/agent/std/src/Search.ts") = await source("Search")
export const StdError: typeof import("../../../packages/smithers/agent/std/src/StdError.ts") = await source("StdError")
export const Contract: typeof import("../../../packages/smithers/agent/std/src/SearchContract.ts") = await source(
  "SearchContract"
)
export const Conformance: typeof import("../../../packages/smithers/agent/std/src/SearchConformance.ts") = await source(
  "SearchConformance"
)
export const PortableSearch: typeof import("../../../packages/smithers/agent/std/src/PortableSearch.ts") = await source(
  "PortableSearch"
)
export const NativeSearch: typeof import("../../../packages/smithers/agent/std/src/NativeSearch.ts") = await source(
  "NativeSearch"
)
// The pieces both shipped peers share, so a new peer cannot drift from them.
export const Grouping: typeof import("../../../packages/smithers/agent/std/src/internal/Grouping.ts") = await source(
  "internal/Grouping"
)
export const Ignore: typeof import("../../../packages/smithers/agent/std/src/internal/Ignore.ts") = await source(
  "internal/Ignore"
)
export const LinearRegex: typeof import("../../../packages/smithers/agent/std/src/internal/LinearRegex.ts") =
  await source("internal/LinearRegex")
export const Text: typeof import("../../../packages/smithers/agent/std/src/internal/Text.ts") = await source(
  "internal/Text"
)
export const Walk: typeof import("../../../packages/smithers/agent/std/src/internal/Walk.ts") = await source(
  "internal/Walk"
)
export const Failure: typeof import("../../../packages/smithers/agent/std/src/internal/SearchContract.ts") =
  await source("internal/SearchContract")

export type GrepInput = import("../../../packages/smithers/agent/std/src/Search.ts").GrepInput
export type GrepLine = import("../../../packages/smithers/agent/std/src/Search.ts").GrepLine
export type GrepMatch = import("../../../packages/smithers/agent/std/src/Search.ts").GrepMatch
export type GrepOutput = import("../../../packages/smithers/agent/std/src/Search.ts").GrepOutput
export type GlobInput = import("../../../packages/smithers/agent/std/src/Search.ts").GlobInput
export type GlobOutput = import("../../../packages/smithers/agent/std/src/Search.ts").GlobOutput
export type SearchService = import("../../../packages/smithers/agent/std/src/Search.ts").Search
export type Failed = import("../../../packages/smithers/agent/std/src/StdError.ts").StdError
export type Scope = import("../../../packages/smithers/agent/std/src/internal/Ignore.ts").Scope
export type EditInput = import("../../../packages/smithers/agent/std/src/Edit.ts").Input
export type EditOutput = import("../../../packages/smithers/agent/std/src/Edit.ts").Output
export type FileSystem = import("effect/FileSystem").FileSystem
export type Path = import("effect").Path.Path
export type Services = import("effect").Context.Context<
  import("effect/FileSystem").FileSystem | import("effect").Path.Path
>
export type Effect<A, E = never, R = never> = import("effect").Effect.Effect<A, E, R>
