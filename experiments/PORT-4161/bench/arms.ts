// Three ways to get a repository's text to a reader, besides the git snapshot.
import * as Effect from "effect/Effect"
import type { CodeStorage } from "../../../packages/effect-code-storage/src/index.ts"
import { Corpus, type Match, type SourceFile } from "../src/corpus.ts"
import { REPO } from "./host.ts"

/** Today: the package's own calls. It has no search, so searching means listing and reading every file. */
export const readEverything = async (client: CodeStorage.Client, ref: string, concurrency: number) => {
  const files = await Effect.runPromise(Effect.gen(function*() {
    const entries: Array<CodeStorage.FileEntry> = []
    let cursor: string | undefined
    do {
      const page: CodeStorage.FilesPage = yield* client.listFiles(REPO, { ref, recursive: true, limit: 5000, cursor })
      entries.push(...page.entries)
      cursor = page.nextCursor
    } while (cursor !== undefined)
    return yield* Effect.forEach(
      entries.filter(({ mode }) => mode.startsWith("100")),
      ({ path }) =>
        client.readFile(REPO, { ref, path, maxBytes: 64 * 1024 * 1024 }).pipe(
          Effect.map(({ bytes }): SourceFile => ({ path, bytes }))
        ),
      { concurrency }
    )
  }))
  return new Corpus(files)
}

/** Today: opening one page, the file list and one file. */
export const openOne = (client: CodeStorage.Client, ref: string, path: string) =>
  Effect.runPromise(Effect.gen(function*() {
    yield* client.listFiles(REPO, { ref, recursive: true, limit: 5000 })
    return (yield* client.readFile(REPO, { ref, path, maxBytes: 512 * 1024 })).bytes
  }))

const api = (origin: string, action: string) => `${origin}/api/repos/${encodeURIComponent(REPO)}/${action}`
const headers = { authorization: "Bearer local" }

/** Improved, first way: wrap the provider's server-side grep. One request a query. */
export const grepBody = (ref: string, pattern: string, flags: ReadonlyArray<string>) =>
  JSON.stringify({ flags, pattern, ref })
export const serverGrep = async (origin: string, body: string): Promise<Array<Match>> => {
  const response = await fetch(api(origin, "grep"), { method: "POST", headers, body })
  if (!response.ok) throw new Error(`grep ${response.status}`)
  return ((await response.json()) as { matches: Array<Match> }).matches
}

/** Improved, second way: wrap the provider's archive, and search it here. */
export const archive = async (origin: string, ref: string): Promise<Map<string, Uint8Array>> => {
  const response = await fetch(`${api(origin, "archive")}?ref=${ref}`, { headers })
  if (!response.ok) throw new Error(`archive ${response.status}`)
  return untar(
    new Uint8Array(await new Response(response.body!.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
  )
}
/** Moves an archive to another commit: which paths changed, then each changed file. */
export const refreshArchive = async (origin: string, held: Map<string, Uint8Array>, base: string, ref: string) => {
  const response = await fetch(`${api(origin, "diff")}?base=${base}&ref=${ref}`, { headers })
  const { files } = (await response.json()) as { files: Array<{ state: string; path: string }> }
  const next = new Map(held)
  const queue = files.filter(({ path, state }) => state === "D" ? (next.delete(path), false) : true)
  await Promise.all(Array.from({ length: 32 }, async () => {
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      const answer = await fetch(`${api(origin, "file")}?ref=${ref}&path=${encodeURIComponent(file.path)}`, { headers })
      next.set(file.path, new Uint8Array(await answer.arrayBuffer()))
    }
  }))
  return next
}
/** In git's order, which a refresh that adds files does not keep. */
export const corpusOf = (files: Map<string, Uint8Array>) =>
  new Corpus(
    [...files].map(([path, bytes]) => ({ path, bytes, key: Buffer.from(path) }))
      .sort((a, b) => Buffer.compare(a.key, b.key))
  )

/** Regular files of a POSIX tar, with pax long names. */
const untar = (tar: Uint8Array): Map<string, Uint8Array> => {
  const files = new Map<string, Uint8Array>()
  const decoder = new TextDecoder()
  const text = (at: number, length: number) => decoder.decode(tar.subarray(at, at + length)).split("\0")[0]!
  let longName: string | undefined
  for (let at = 0; at + 512 <= tar.length && tar[at] !== 0;) {
    const size = parseInt(text(at + 124, 12), 8)
    const type = String.fromCharCode(tar[at + 156]!)
    const body = tar.subarray(at + 512, at + 512 + size)
    if (type === "x") {
      // Records are "<length> <key>=<value>\n", where the length counts bytes.
      for (let from = 0; from < body.length;) {
        const length = parseInt(decoder.decode(body.subarray(from, from + 10)), 10)
        const record = decoder.decode(body.subarray(from, from + length - 1))
        const match = /^\d+ path=([^]*)$/.exec(record)
        if (match !== null) longName = match[1]
        from += length
      }
    } else if (type !== "g") {
      const prefix = text(at + 345, 155)
      const name = longName ?? (prefix === "" ? "" : `${prefix}/`) + text(at, 100)
      longName = undefined
      if (type === "0") files.set(name, body)
    }
    at += 512 + Math.ceil(size / 512) * 512
  }
  return files
}
