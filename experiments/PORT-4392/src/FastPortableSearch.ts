/**
 * The best improvement on the current stack: `PortableSearch`'s own walk, the
 * same `FileSystem` service and the same answers, with each file read whole
 * and scanned by the lazy DFA behind a literal check. It keeps nothing
 * between calls, so every call still reads the whole tree.
 */
import {
  Contract,
  type Effect as Fx,
  effect,
  type FileSystem as FileSystemService,
  type Failed,
  type GrepInput,
  type GrepOutput,
  type Path as PathService,
  PortableSearch,
  Search,
  type SearchService,
  type Services,
  Text,
  Walk
} from "./base.ts"
import { cannotMatch, isBinary, patternOf, scan } from "./scan.ts"

const { Effect, FileSystem, Path } = effect
const BATCH = 64

const grep = (input: GrepInput): Fx<GrepOutput, Failed, FileSystemService | PathService> =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const included = (relative: string, basename: string) => Contract.includedByGlobs(input.globs, relative, basename)
    const walked = yield* Walk.files(fileSystem, path, input.root, input.hidden, input.noIgnore, included)
    // A named file keeps the original's own refusals and streaming.
    if (walked.explicitFile) {
      return yield* PortableSearch.make(yield* Effect.context<FileSystemService | PathService>()).grep(input)
    }
    const globbed = walked.files.filter((file) =>
      included(Walk.relativeForPattern(path, input.root, file), path.basename(file))
    )
    const links = yield* Walk.symbolicLinks(fileSystem, globbed)
    const files = globbed.filter((_, index) => !links[index])
    const pattern = patternOf(input)
    const matches: Array<GrepOutput["matches"][number]> = []
    const found: Array<string> = []
    let total = 0
    let skippedBinary = 0
    for (let from = 0; from < files.length; from += BATCH) {
      const batch = files.slice(from, from + BATCH)
      const contents = yield* Effect.forEach(
        batch,
        (file) => fileSystem.readFile(file).pipe(Effect.orElseSucceed(() => undefined)),
        { concurrency: 16 }
      )
      for (let index = 0; index < batch.length; index++) {
        const bytes = contents[index]
        if (bytes === undefined) continue
        const file = batch[index]!
        if (bytes.length <= PortableSearch.MAX_LINE_UNITS && cannotMatch(pattern, bytes)) {
          if (bytes.includes(0)) skippedBinary++
          continue
        }
        let decoded: string | undefined
        const text = () => decoded ??= new TextDecoder().decode(bytes)
        if (isBinary(bytes, text)) {
          skippedBinary++
          continue
        }
        const result = scan(pattern, input, file, text(), input.limit - matches.length)
        if (result.count === 0) continue
        total += input.filesWithMatches ? 1 : result.count
        if (input.filesWithMatches && found.length < input.limit) found.push(file)
        matches.push(...result.matches)
      }
    }
    const outcome = { matches, files: found, total, filesSearched: files.length, skippedBinary }
    return yield* answer(input, outcome, walked.ignored)
  })

/** The result, its truncation notice and its empty-result diagnosis, as the original words them. */
export const answer = (
  input: GrepInput,
  found: Pick<GrepOutput, "matches" | "files" | "filesSearched" | "skippedBinary"> & { readonly total: number },
  ignored: boolean
): Fx<GrepOutput, never, FileSystemService | PathService> =>
  Effect.gen(function*() {
    const fileSystem = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const truncated = found.total > input.limit
    const unsatisfiable = found.total > 0 ? undefined : yield* Contract.unsatisfiableNotice({
      fileSystem,
      path,
      root: input.root,
      globs: input.globs,
      hidden: input.hidden,
      noIgnore: input.noIgnore,
      ignored
    })
    return {
      matches: found.matches,
      files: found.files,
      filesSearched: found.filesSearched,
      skippedBinary: found.skippedBinary,
      truncated,
      ...(truncated
        ? { notice: Text.notice(input.filesWithMatches ? "files" : "matches", input.limit, found.total) }
        : {}),
      ...(unsatisfiable === undefined ? {} : { notice: unsatisfiable })
    }
  })

export const make = (services: Services): SearchService =>
  Search.make({
    grep: (input) => Effect.provide(grep(input), services),
    glob: PortableSearch.make(services).glob
  })
