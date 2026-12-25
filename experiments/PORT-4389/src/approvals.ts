/**
 * Approve a flow, then resume it later, side by side with today's behavior.
 *
 * Discovery, source verification, pinning, restoring and loading are all the
 * original `@smthrs/registry`. The one thing that differs per policy is what
 * the original sees when it reads the project's lockfile: the whole file, or a
 * stand-in that names only the packages the flow can load. The original's own
 * drift check then decides, so a candidate approval is refused by the same code
 * path that refuses today.
 */

import { type Change, type Closure, explain, type Query } from "./closure.ts"
import { Descriptor, Effect, Executable, ExecutionSnapshot, FileSystem, Path, PlatformError, Registry } from "./base.ts"
import { locate, type Located, lockfiles, type Measured, measuring, merged, queryOf } from "./dependencies.ts"
import { Unsupported } from "./lockGraph.ts"

/**
 * - `today`: the original, untouched.
 * - `project`: one closure for all of a project's flows, the smallest change to
 *   the current design.
 * - `flow`: one closure per flow.
 */
export type Policy = "today" | "project" | "flow"

export interface Options {
  readonly root: string
  readonly policy: Policy
  /**
   * Packages that run flows and so belong to every approval. Naming the
   * command-line host keeps an approval at least as strict as today for every
   * package the lockfile lists as loadable.
   */
  readonly host?: ReadonlyArray<string>
}

export const defaultHost = ["@smthrs/cli"]

interface Flow {
  readonly name: string
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- the original's class is loaded at run time
  readonly descriptor: any
  /** The execution digest a person approves. */
  readonly digest: string
  readonly measured: Measured | undefined
  readonly query: Query | undefined
  readonly contents: string | undefined
}

interface Receipt {
  readonly flow: string
  readonly query: Query | undefined
  readonly closure: Closure | undefined
}

export type Resumed =
  | { readonly _tag: "Resumed"; readonly flow: string; readonly priority: number | undefined }
  | {
      readonly _tag: "Refused"
      readonly flow: string
      readonly code: string
      readonly message: string
      readonly changes: ReadonlyArray<Change>
    }

/** What the original reads in place of the lockfile, or `undefined` for the lockfile itself. */
const standIn = (located: Located, measured: Measured): string | undefined =>
  measured._tag === "Closure"
    ? `dependency closure ${measured.closure.digest}`
    : // Beside the project, the original reads the whole file by itself.
      located.project === ""
      ? undefined
      : `whole lockfile ${measured.digest}`

/** The original's file system, with this project's lockfiles replaced by `contents`. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- services come from the checkout at run time
const through = (fs: any, path: any, root: string, contents: string | undefined): any => {
  if (contents === undefined) return fs
  const hidden = new Set(lockfiles.map((name) => path.join(path.resolve(root), name)))
  const shown = path.join(path.resolve(root), lockfiles[0]!)
  return {
    ...fs,
    readFile: (file: string) =>
      !hidden.has(file)
        ? fs.readFile(file)
        : file === shown
          ? Effect.succeed(new TextEncoder().encode(contents))
          : Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "FileSystem",
                method: "readFile",
                pathOrDescriptor: file
              })
            )
  }
}

/** Opens a project under one policy. */
export const open = ({ host = defaultHost, policy, root }: Options) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const receipts = path.join(root, ".flows", "dependencies")
    const under = (contents: string | undefined) =>
      Effect.provideService(FileSystem.FileSystem, through(fs, path, root, contents))

    const scan = Effect.gen(function* () {
      return yield* (yield* Registry.Registry).list()
    }).pipe(Effect.provide(Registry.layerProject({ root })))

    /** Each flow's descriptor with the identity this policy gives it. */
    const flows = Effect.gen(function* () {
      const found = yield* scan
      const located: Located = yield* locate(root)
      const measure = measuring(located)
      const own = found.map((descriptor: unknown) => queryOf(descriptor, located, host, path))
      const queries = policy === "project" ? merged(own, measure) : own
      const listed: Array<Flow> = []
      for (const [index, descriptor] of found.entries()) {
        const query = queries[index]!
        const measured = policy === "today" ? undefined : measure(query)
        const contents = measured === undefined ? undefined : standIn(located, measured)
        const identified =
          contents === undefined
            ? descriptor
            : new Descriptor.FlowDescriptor({
                ...descriptor,
                lockfiles: {
                  root: descriptor.lockfiles.root,
                  digest: yield* ExecutionSnapshot.measureLockfiles(root).pipe(under(contents))
                }
              })
        listed.push({
          name: descriptor.name,
          descriptor: identified,
          digest: Descriptor.executionDigest(identified),
          measured,
          query: query instanceof Unsupported ? undefined : query,
          contents
        })
      }
      return listed
    })

    /** Pins one flow's approved source and dependency identity, and returns the approved digest. */
    const approve = (name: string) =>
      Effect.gen(function* () {
        const flow = (yield* flows).find((candidate: Flow) => candidate.name === name)!
        yield* Effect.gen(function* () {
          const executable = yield* Executable.fromDescriptor(flow.descriptor, { delegates: [] })
          yield* (yield* ExecutionSnapshot.makeFileSystem({ root })).pin(executable)
        }).pipe(under(flow.contents))
        const receipt: Receipt = {
          flow: name,
          query: flow.query,
          closure: flow.measured?._tag === "Closure" ? flow.measured.closure : undefined
        }
        yield* fs.makeDirectory(receipts, { recursive: true })
        yield* fs.writeFileString(path.join(receipts, `${flow.digest}.json`), JSON.stringify(receipt))
        return flow.digest
      })

    /** Loads exactly the approved source, or says what no longer matches the approval. */
    const resume = (approved: string) =>
      Effect.gen(function* () {
        const receipt: Receipt = JSON.parse(yield* fs.readFileString(path.join(receipts, `${approved}.json`)))
        // The approved code's imports, not those of a flow edited since. A
        // tampered receipt only yields a digest the pinned manifest refuses.
        const located: Located = yield* locate(root)
        const measured =
          policy === "today"
            ? undefined
            : measuring(located)(receipt.query ?? new Unsupported("approved against the whole lockfile"))
        return yield* Effect.gen(function* () {
          const snapshots = yield* ExecutionSnapshot.makeFileSystem({ root })
          const { descriptor } = yield* snapshots.restore(approved)
          const executable = yield* Executable.fromDescriptor(descriptor, { delegates: [], snapshots })
          return { _tag: "Resumed", flow: receipt.flow, priority: executable.lowered.priority } as Resumed
        }).pipe(
          under(measured === undefined ? undefined : standIn(located, measured)),
          Effect.catch((error: { readonly code: string; readonly message: string }) =>
            Effect.succeed({
              _tag: "Refused",
              flow: receipt.flow,
              code: error.code,
              message: error.message,
              changes:
                receipt.closure === undefined || measured?._tag !== "Closure"
                  ? []
                  : explain(receipt.closure, measured.closure)
            } as Resumed)
          )
        )
      })

    /** Which flows need a new approval once a changed lockfile, `contents`, is installed. Not for `today`. */
    const impact = (lockfile: string, contents: Uint8Array) =>
      Effect.gen(function* () {
        const located: Located = yield* locate(root)
        const after = measuring({ ...located, installed: undefined, files: new Map([[lockfile, contents]]) })
        return (yield* flows).map((flow: Flow) => {
          const now = flow.measured!
          const then = now._tag === "Whole" ? now : after(flow.query!)
          // Without two closures to compare, the whole lockfile is the identity.
          if (now._tag === "Whole" || then._tag === "Whole") {
            return {
              name: flow.name,
              affected: true,
              changes: [],
              whole: (then as typeof now & { _tag: "Whole" }).reason
            }
          }
          return {
            name: flow.name,
            affected: now.closure.digest !== then.closure.digest,
            changes: explain(now.closure, then.closure),
            whole: undefined
          }
        })
      })

    return { flows, approve, resume, impact }
  })

/** `effect 4.1.1 -> 4.1.2, loaded through @smthrs/flow > effect` */
export const describe = ({ after, before, name, via }: Change): string => {
  const versions = (found: ReadonlyArray<string>) => (found.length === 0 ? "absent" : found.join(" + "))
  const moved =
    before.join() === after.join()
      ? `${versions(after)} has different content or resolves differently`
      : `${versions(before)} -> ${versions(after)}`
  return `${name} ${moved}${via.length > 1 ? `, loaded through ${via.join(" > ")}` : ", imported directly"}`
}
