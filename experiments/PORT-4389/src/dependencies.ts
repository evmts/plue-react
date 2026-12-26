/**
 * Finds what governs a project's installed packages and measures each flow's
 * share of it.
 */

import { isBuiltin } from "node:module"
import { digest, Effect, FileSystem, Path } from "./base.ts"
import { type Closure, measurer, type Query } from "./closure.ts"
import { type LockGraph, read, Unsupported } from "./lockGraph.ts"

/** The files `measureLockfiles` hashes today, in its order. */
export const lockfiles = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"]

/** What each installer writes about the tree it really laid down, and the lockfile it read. */
const installRecords = [
  ["node_modules/.pnpm/lock.yaml", "pnpm-lock.yaml"],
  ["node_modules/.package-lock.json", "package-lock.json"]
] as const

export interface Located {
  /** The directory that holds the lockfile, which may be above the project. */
  readonly directory: string
  /** The project directory, relative to `directory`. */
  readonly project: string
  readonly files: ReadonlyMap<string, Uint8Array>
  /** The installer's record, when there is exactly one. */
  readonly installed: readonly [record: string, lockfile: string, text: string] | undefined
}

/** A flow's dependency identity, or why only the whole lockfile can stand for it. */
export type Measured =
  | { readonly _tag: "Closure"; readonly closure: Closure }
  | { readonly _tag: "Whole"; readonly reason: string; readonly digest: string }

const text = (bytes: Uint8Array): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes)

/** Walks up to the first directory with a lockfile, stopping at the repository boundary. */
export const locate = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const readOption = (file: string) =>
      fs.readFile(file).pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(undefined)))
    for (let directory = path.resolve(root); ;) {
      const files = new Map<string, Uint8Array>()
      for (const name of lockfiles) {
        const bytes = yield* readOption(path.join(directory, name))
        if (bytes !== undefined) files.set(name, bytes)
      }
      const parent = path.dirname(directory)
      const boundary =
        (yield* fs.exists(path.join(directory, ".git"))) || (yield* fs.exists(path.join(directory, ".jj")))
      if (files.size === 0 && !boundary && parent !== directory) {
        directory = parent
        continue
      }
      const installed = []
      for (const [record, lockfile] of installRecords) {
        const bytes = yield* readOption(path.join(directory, record))
        if (bytes !== undefined) installed.push([record, lockfile, text(bytes)] as const)
      }
      return {
        directory,
        project: path.relative(directory, path.resolve(root)).split(path.sep).join("/"),
        files,
        installed: installed.length === 1 ? installed[0] : undefined
      } as Located
    }
  })

/** Runs `make` once, and repeats its failure rather than its work. */
const lazily = <A>(make: () => A): (() => A) => {
  let settled: (() => A) | undefined
  return () => {
    if (settled === undefined) {
      try {
        const value = make()
        settled = () => value
      } catch (cause) {
        settled = () => {
          throw cause
        }
      }
    }
    return settled()
  }
}

/** Measures queries against one located dependency state. */
export const measuring = (located: Located): ((query: Query | Unsupported) => Measured) => {
  const whole = lazily(() => digest(JSON.stringify([...located.files].map(([name, bytes]) => [name, digest(bytes)]))))
  const measure = lazily((): ((query: Query) => Closure) => {
    const { files, installed } = located
    const committed = (name: string): LockGraph | undefined => {
      const bytes = files.get(name)
      return bytes === undefined ? undefined : read(name, text(bytes))
    }
    if (installed !== undefined) {
      const [record, lockfile, contents] = installed
      return measurer(
        read(record, contents),
        digest,
        isBuiltin,
        lazily(() => committed(lockfile))
      )
    }
    if (files.size !== 1) {
      throw new Unsupported(files.size === 0 ? "there is no lockfile" : "several lockfiles and no install record")
    }
    return measurer(committed([...files.keys()][0]!)!, digest, isBuiltin)
  })
  return (query) => {
    try {
      if (query instanceof Unsupported) throw query
      return { _tag: "Closure", closure: measure()(query) }
    } catch (cause) {
      // Only a construct this reader declines falls back. A defect surfaces.
      if (!(cause instanceof Unsupported)) throw cause
      return { _tag: "Whole", reason: cause.message, digest: whole() }
    }
  }
}

/** Authorities under which a flow starts no other program. Anything else might. */
const inProcess = /^(fs|net|model|memory|jj):|^(read|grep|glob|ls)$/
const processModules = /^(node:)?child_process$|^bun$|^effect\/process(\/|$)/

/**
 * A program that a flow starts loads packages the flow's imports do not show,
 * so only the whole lockfile can stand for them, as it does today.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- as in `queryOf`
export const mayRunCommands = ({ body, capabilities }: any): boolean =>
  capabilities.some((capability: string) => !inProcess.test(capability)) ||
  (body.hostImports ?? []).some((specifier: string) => processModules.test(specifier))

/** Reads what a descriptor loads from fields discovery already measured. */
export const queryOf = (
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the original's descriptor class is loaded at run time
  descriptor: any,
  located: Located,
  host: ReadonlyArray<string>,
  path: { readonly dirname: (file: string) => string; readonly join: (...parts: Array<string>) => string } & {
    readonly relative: (from: string, to: string) => string
    readonly sep: string
  },
  /** `ignored` only measures what the rule above costs. No approval uses it. */
  commands: "whole" | "ignored" = "whole"
): Query | Unsupported => {
  const { body } = descriptor
  if (commands === "whole" && mayRunCommands(descriptor)) return new Unsupported("the flow may run commands")
  const place = (directory: string) => path.relative(located.directory, directory).split(path.sep).join("/")
  if (body._tag !== "Module") return { directories: [], specifiers: [], host, project: located.project }
  const imports: ReadonlyArray<{ readonly path: string; readonly contentDigest?: string }> = body.imports ?? []
  if (imports.some((module) => module.contentDigest === undefined)) {
    return new Unsupported("the flow computes which module it loads")
  }
  const entry = path.dirname(body.path)
  return {
    directories: [...new Set([entry, ...imports.map((module) => path.dirname(path.join(entry, module.path)))])]
      .map(place)
      .sort(),
    specifiers: [...(body.hostImports ?? [])].sort(),
    host,
    project: located.project
  }
}

/**
 * The project-wide variant: one question for every flow whose packages are
 * known. The others keep the whole lockfile, so that one flow which runs
 * commands does not decide for all.
 */
export const merged = (
  queries: ReadonlyArray<Query | Unsupported>,
  measure: (query: Query | Unsupported) => Measured
): ReadonlyArray<Query | Unsupported> => {
  const known = queries.filter((query): query is Query => measure(query)._tag === "Closure")
  const union = (field: "directories" | "specifiers") => [...new Set(known.flatMap((query) => query[field]))].sort()
  const shared = { ...known[0]!, directories: union("directories"), specifiers: union("specifiers") }
  return queries.map((query) => (known.includes(query as Query) ? shared : query))
}
