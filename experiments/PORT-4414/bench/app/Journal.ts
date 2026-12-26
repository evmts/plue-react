/**
 * The best this package's current file stack can do for a step: ZenFS as
 * today, plus a redo journal. A step's writes stay in a draft; its final states
 * and result go to one journal file; only then do they reach the real paths. A
 * step that runs again after a crash finds its journal, writes the same final
 * states again and returns the recorded result.
 *
 * It uses the candidate's draft over `BrowserFileSystem`, so both arms isolate
 * a step the same way and differ in what they store and how they commit.
 */
import { Action } from "@smthrs/flow"
import * as Effect from "effect/Effect"
import * as FileSystem from "effect/FileSystem"
import * as Option from "effect/Option"
import * as Draft from "../../src/Draft.ts"
import type { Change } from "../../src/Store.ts"
import { fileSystem, type Kind } from "../../src/Volume.ts"

const directory = "/.steps"
const kinds: Readonly<Record<string, Kind>> = { File: "file", Directory: "dir", SymbolicLink: "link" }

interface Entry {
  readonly result: string
  readonly nodes: ReadonlyArray<{ readonly path: string; readonly kind: Kind | null; readonly mode: number; readonly length: number }>
}

/** Reads the volume in place: with one writer at a time, what is there is the snapshot. */
const snapshotOf = (fs: FileSystem.FileSystem) => {
  const blobs: Array<string> = []
  return {
    lookup: (path: string) =>
      Effect.gen(function*() {
        const info = yield* fs.lstat(path).pipe(
          Effect.catch((error) => error.reason._tag === "NotFound" ? Effect.undefined : Effect.fail(error))
        )
        if (info === undefined) return undefined
        const kind = kinds[info.type]!
        return {
          version: 0,
          node: {
            kind,
            mode: info.mode & 0o7777,
            mtime: Option.getOrElse(info.mtime, () => new Date(0)).getTime(),
            target: "",
            content: { blob: blobs.push(path) - 1, size: Number(info.size) }
          }
        }
      }),
    list: (path: string) =>
      Effect.flatMap(fs.readDirectory(path), Effect.forEach((name) =>
        Effect.map(fs.lstat(`${path === "/" ? "" : path}/${name}`), (info) => ({ name, kind: kinds[info.type]! })))),
    read: (blob: number, offset: number, length: number) =>
      Effect.map(fs.readFile(blobs[blob]!), (bytes) => bytes.slice(offset, offset + length))
  }
}

const pack = async (entry: Entry, bodies: ReadonlyArray<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> => {
  const head = new TextEncoder().encode(`${JSON.stringify(entry)}\n`)
  const body = new Uint8Array(await new Blob([head, ...bodies as ReadonlyArray<Uint8Array<ArrayBuffer>>]).arrayBuffer())
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body))
  return new Uint8Array(await new Blob([digest, body]).arrayBuffer())
}

/** The journal entry, or nothing when the file was cut short. */
const unpack = async (file: Uint8Array): Promise<{ readonly entry: Entry; readonly bodies: Uint8Array } | undefined> => {
  if (file.length <= 32) return undefined
  const body = file.slice(32)
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", body))
  if (!digest.every((byte, i) => byte === file[i])) return undefined
  const end = body.indexOf(10)
  return { entry: JSON.parse(new TextDecoder().decode(body.subarray(0, end))), bodies: body.subarray(end + 1) }
}

/**
 * `step(name, body)` over `fs`; `stored` waits until every change so far is in storage. `after` runs once the
 * journal is durable, for a harness, and `applied` once the files are in place.
 */
export const make = (
  fs: FileSystem.FileSystem,
  stored: Effect.Effect<void>,
  after: Effect.Effect<void>,
  applied: (changes: ReadonlyArray<Change>) => Effect.Effect<unknown>
) => {
  const apply = (entry: Entry, bodies: Uint8Array) =>
    Effect.gen(function*() {
      let at = 0
      for (const node of entry.nodes) {
        const bytes = bodies.subarray(at, at + node.length)
        at += node.length
        if (node.kind === null) yield* fs.remove(node.path, { recursive: true, force: true })
        else if (node.kind === "dir") yield* fs.makeDirectory(node.path, { recursive: true, mode: node.mode })
        else yield* fs.writeFile(node.path, bytes, { mode: node.mode })
      }
      yield* stored
      yield* applied(entry.nodes.map(({ kind, path }) => [kind === null ? "remove" : "update", path]))
    })
  return <E, R>(name: string, body: (fs: FileSystem.FileSystem) => Effect.Effect<string, E, R>) =>
    Action.once(name, Action.keyed({
      find: (key) =>
        Effect.gen(function*() {
          const path = `${directory}/${key}`
          if (!(yield* fs.exists(path))) return Option.none<string>()
          const found = yield* Effect.flatMap(fs.readFile(path), (file) => Effect.promise(() => unpack(file)))
          if (found === undefined) return Option.none<string>()
          yield* apply(found.entry, found.bodies)
          return Option.some(found.entry.result)
        }),
      perform: (key) =>
        Effect.gen(function*() {
          const draft = Draft.make(snapshotOf(fs))
          const result = yield* body(fileSystem(draft))
          const bodies: Array<Uint8Array> = []
          const nodes: Array<Entry["nodes"][number]> = []
          for (const [path, node] of draft.changes) {
            let bytes = new Uint8Array(0)
            if (node?.kind === "file") {
              bytes = "bytes" in node.content
                ? node.content.bytes as Uint8Array<ArrayBuffer>
                : (yield* draft.read(path)) as Uint8Array<ArrayBuffer>
            }
            bodies.push(bytes)
            nodes.push({ path, kind: node?.kind ?? null, mode: node?.mode ?? 0, length: bytes.length })
          }
          const entry = { result, nodes }
          yield* fs.makeDirectory(directory, { recursive: true })
          yield* fs.writeFile(`${directory}/${key}`, yield* Effect.promise(() => pack(entry, bodies)))
          yield* stored
          yield* after
          yield* apply(entry, new Uint8Array(yield* Effect.promise(() => new Blob(bodies as Array<BlobPart>).arrayBuffer())))
          return result
        })
    }))
}
