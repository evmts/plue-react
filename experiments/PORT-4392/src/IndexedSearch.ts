/**
 * The search contract answered from a live index.
 *
 * The index decides only which files are worth reading. Those are read
 * through the host's own `FileSystem`, so a guarded host still refuses what
 * it refuses today, and are scanned by the engine `FastPortableSearch` uses.
 */
import {
  type Effect as Fx,
  effect,
  type Failed,
  Failure,
  type FileSystem as FileSystemService,
  type GlobInput,
  type GlobOutput,
  type GrepInput,
  type GrepOutput,
  Contract,
  type Path as PathService,
  PortableSearch,
  Search,
  type SearchService,
  type Services,
  Text
} from "./base.ts"
import { answer } from "./FastPortableSearch.ts"
import { cannotMatch, isBinary, patternOf, scan } from "./scan.ts"
import { type Look, TreeIndex } from "./TreeIndex.ts"

const { Effect, FileSystem, Path } = effect

/** Runs index work in slices, so a caller's timeout or interruption is served between them. */
export const driven = <A>(work: Generator<void, A>): Fx<A> =>
  Effect.gen(function*() {
    while (true) {
      const step = work.next()
      if (step.done === true) return step.value
      yield* Effect.yieldNow
    }
  })

const isFile = (root: string): Fx<boolean, Failed, FileSystemService> =>
  Effect.flatMap(FileSystem.FileSystem, (fileSystem) =>
    fileSystem.stat(root).pipe(
      Effect.mapError((error) => Failure.rootFailure(root, error)),
      Effect.tap((info) =>
        info.type === "File" ? Effect.void : fileSystem.readDirectory(root).pipe(
          Effect.mapError((error) => Failure.rootFailure(root, error))
        )
      ),
      Effect.map((info) => info.type === "File")
    ))

const grep = (
  index: TreeIndex,
  original: SearchService,
  input: GrepInput
): Fx<GrepOutput, Failed, FileSystemService | PathService> =>
  Effect.gen(function*() {
    if (yield* isFile(input.root)) return yield* original.grep(input)
    const fileSystem = yield* FileSystem.FileSystem
    const pattern = patternOf(input)
    const look: Look = yield* driven(index.look({ ...input, need: pattern.need, insensitive: pattern.insensitive }))
    if (look.oversize) return yield* original.grep(input)
    const matches: Array<GrepOutput["matches"][number]> = []
    const files: Array<string> = []
    let total = 0
    let skippedBinary = look.binary
    const BATCH = 32
    for (let from = 0; from < look.candidates.length; from += BATCH) {
      const batch = look.candidates.slice(from, from + BATCH)
      const contents = yield* Effect.forEach(
        batch,
        (file) => fileSystem.readFile(file).pipe(Effect.orElseSucceed(() => undefined)),
        { concurrency: 16 }
      )
      for (let at = 0; at < batch.length; at++) {
        const bytes = contents[at]
        if (bytes === undefined) continue
        // A file that turned binary since the look is caught below, or cannot match at all.
        if (bytes.length <= PortableSearch.MAX_LINE_UNITS && cannotMatch(pattern, bytes)) continue
        const text = new TextDecoder().decode(bytes)
        if (isBinary(bytes, () => text)) {
          skippedBinary++
          continue
        }
        const file = batch[at]!
        const result = scan(pattern, input, file, text, input.limit - matches.length)
        if (result.count === 0) continue
        total += input.filesWithMatches ? 1 : result.count
        if (input.filesWithMatches && files.length < input.limit) files.push(file)
        matches.push(...result.matches)
      }
    }
    const outcome = { matches, files, total, filesSearched: look.files.length, skippedBinary }
    return yield* answer(input, outcome, look.ignored)
  })

const glob = (
  index: TreeIndex,
  original: SearchService,
  input: GlobInput
): Fx<GlobOutput, Failed, FileSystemService | PathService> =>
  Effect.gen(function*() {
    if (yield* isFile(input.root)) return yield* original.glob(input)
    const look = yield* driven(index.look({ ...input, globs: [input.pattern] }))
    const paths = look.files.slice(0, input.limit)
    const truncated = look.files.length > input.limit
    const unsatisfiable = look.files.length > 0 ? undefined : yield* Contract.unsatisfiableNotice({
      fileSystem: yield* FileSystem.FileSystem,
      path: yield* Path.Path,
      root: input.root,
      globs: [input.pattern],
      hidden: input.hidden,
      noIgnore: input.noIgnore,
      ignored: look.ignored
    })
    return {
      paths,
      total: look.files.length,
      truncated,
      ...(truncated ? { notice: Text.notice("entries", paths.length, look.files.length) } : {}),
      ...(unsatisfiable === undefined ? {} : { notice: unsatisfiable })
    }
  })

export const makeIndex = (services: Services): TreeIndex => new TreeIndex(effect.Context.get(services, Path.Path))

export const make = (services: Services, index: TreeIndex = makeIndex(services)): SearchService => {
  const original = PortableSearch.make(services)
  return Search.make({
    grep: (input) => Effect.provide(grep(index, original, input), services),
    glob: (input) => Effect.provide(glob(index, original, input), services)
  })
}
