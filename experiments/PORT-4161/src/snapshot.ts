// A whole repository at one commit, held by the reader: every file opens and every line is searched without the
// network, and moving to another commit transfers only what changed. Everything reachable is matched against its git
// object id starting from the commit the caller named, so a wrong, cut or altered answer never becomes a snapshot.
import { Corpus, type Match, type Query } from "./corpus.ts"
import { type GitObject, objectId, type ObjectStore, type ObjectType, readTree, treeOf, unpack } from "./objects.ts"
import { capabilities, type Capabilities, fetchPack, type Remote, SnapshotError } from "./protocol.ts"

export type { Match, Query } from "./corpus.ts"
export { type Remote, SnapshotError, type SnapshotErrorCode } from "./protocol.ts"

export interface FetchOptions {
  /** Leave files over this many bytes out, when the server can. They are listed in `omitted`. */
  readonly blobLimit?: number | undefined
  readonly maxPackBytes?: number | undefined
  /** All objects together, inflated. */
  readonly maxTotalBytes?: number | undefined
  readonly signal?: AbortSignal | undefined
}

export interface File {
  readonly path: string
  readonly mode: string
  readonly id: string
}

export interface SearchResult {
  readonly matches: ReadonlyArray<Match>
  readonly truncated: boolean
  /** Files the search could not look in, because the snapshot does not hold them. */
  readonly unsearched: ReadonlyArray<string>
}

const MIB = 1024 * 1024
const MAGIC = "SMSNAP1\n"
const TYPES: ReadonlyArray<ObjectType> = ["commit", "tree", "blob"]

const requireCommitId = (commit: string): void => {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new SnapshotError("invalid_argument", "a commit is 40 lowercase hex digits")
}

export class Snapshot {
  readonly commit: string
  /** Files and symbolic links, sorted by path in git's order. Submodules are left out. */
  readonly files: ReadonlyArray<File>
  readonly omitted: ReadonlyArray<string>
  /** What the last fetch transferred: the pack, in bytes. */
  readonly packBytes: number
  readonly #objects: ObjectStore
  readonly #byPath: ReadonlyMap<string, File>
  #corpus: Corpus | undefined

  private constructor(commit: string, available: ObjectStore, packBytes: number, mayOmit: boolean) {
    const objects = new Map<string, GitObject>()
    const files: Array<File> = []
    const omitted: Array<string> = []
    const need = (id: string, type: ObjectType): GitObject => {
      const object = available.get(id)
      if (object === undefined || object.type !== type) throw new SnapshotError("corrupt", `a ${type} is missing`)
      objects.set(id, object)
      return object
    }
    const walk = (id: string, prefix: string): void => {
      for (const entry of readTree(need(id, "tree").data)) {
        const path = prefix + entry.name
        if (entry.mode === "40000") walk(entry.id, `${path}/`)
        else if (entry.mode !== "160000") {
          files.push({ path, mode: entry.mode, id: entry.id })
          if (mayOmit && !available.has(entry.id)) omitted.push(path)
          else need(entry.id, "blob")
        }
      }
    }
    walk(treeOf(need(commit, "commit")), "")
    this.commit = commit
    this.files = files
    this.omitted = omitted
    this.packBytes = packBytes
    this.#objects = objects
    this.#byPath = new Map(files.map((file) => [file.path, file]))
  }

  static async #fetch(remote: Remote, server: Capabilities, commit: string, from: Snapshot | undefined, options: FetchOptions) {
    requireCommitId(commit)
    const blobLimit = server.filter ? options.blobLimit : undefined
    const maxTotalBytes = options.maxTotalBytes ?? 1024 * MIB
    const pack = await fetchPack(remote, {
      want: commit,
      have: from?.commit,
      // The server assumes a `have` is complete; with files left out, a delta could name a base that is not here.
      thin: from !== undefined && from.omitted.length === 0,
      blobLimit,
      maxPackBytes: options.maxPackBytes ?? 256 * MIB,
      signal: options.signal
    })
    const known: ObjectStore = from === undefined ? new Map() : from.#objects
    const fresh = await unpack(pack, known, {
      maxObjects: 2_000_000,
      maxObjectBytes: Math.min(maxTotalBytes, 256 * MIB),
      maxTotalBytes
    })
    for (const [id, object] of known) if (!fresh.has(id)) fresh.set(id, object)
    const mayOmit = blobLimit !== undefined || (from !== undefined && from.omitted.length > 0)
    return new Snapshot(commit, fresh, pack.length, mayOmit)
  }

  /** Fetches `commit` whole. */
  static async clone(remote: Remote, commit: string, options: FetchOptions = {}): Promise<Snapshot> {
    requireCommitId(commit)
    return Snapshot.#fetch(remote, await capabilities(remote, options.signal), commit, undefined, options)
  }

  /**
   * The snapshot at another commit, transferring what this one lacks. This one is unchanged, so a failed update loses
   * nothing. If the server no longer has this commit it sends the new one whole.
   */
  async update(remote: Remote, commit: string, options: FetchOptions = {}): Promise<Snapshot> {
    if (commit === this.commit) return this
    // Whether the server can leave files out only matters when asked to; otherwise save the round trip.
    const server = options.blobLimit === undefined ? { filter: false } : await capabilities(remote, options.signal)
    return Snapshot.#fetch(remote, server, commit, this, options)
  }

  /** A file's bytes; a symbolic link's are its target. Undefined for a path the commit lacks. */
  read(path: string): Uint8Array | undefined {
    const file = this.#byPath.get(path)
    if (file === undefined) return undefined
    const object = this.#objects.get(file.id)
    if (object === undefined) throw new SnapshotError("too_large", "the file was left out of the snapshot")
    return object.data
  }

  /** Every line that matches, in path order, as `git grep -I` gives them. */
  search(query: Query): SearchResult {
    const regular = this.files.filter((file) => file.mode.startsWith("100"))
    this.#corpus ??= new Corpus(regular.flatMap(({ id, path }) => {
      const object = this.#objects.get(id)
      return object === undefined ? [] : [{ path, bytes: object.data }]
    }))
    return { ...this.#corpus.search(query), unsearched: this.omitted }
  }

  /** The snapshot as one gzip blob, to keep in OPFS or IndexedDB. */
  async save(): Promise<Uint8Array> {
    const encoder = new TextEncoder()
    const size = [...this.#objects.values()].reduce((sum, { data }) => sum + 5 + data.length, 0)
    const out = new Uint8Array(MAGIC.length + 41 + size)
    out.set(encoder.encode(MAGIC + this.commit))
    let at = MAGIC.length + 40
    out[at++] = this.omitted.length > 0 ? 1 : 0
    const view = new DataView(out.buffer)
    for (const { data, type } of this.#objects.values()) {
      out[at] = TYPES.indexOf(type)
      view.setUint32(at + 1, data.length)
      out.set(data, at + 5)
      at += 5 + data.length
    }
    return through(out, new CompressionStream("gzip"))
  }

  /** Reads {@link save}'s bytes back, checking every object again: damaged storage fails `corrupt`. */
  static async load(saved: Uint8Array): Promise<Snapshot> {
    const bad = (): never => {
      throw new SnapshotError("corrupt", "not a saved snapshot")
    }
    const bytes = await through(saved, new DecompressionStream("gzip")).catch(bad)
    const start = MAGIC.length + 41
    const head = new TextDecoder().decode(bytes.subarray(0, start - 1))
    const commit = head.slice(MAGIC.length)
    if (!head.startsWith(MAGIC) || !/^[0-9a-f]{40}$/.test(commit)) bad()
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const objects: Array<GitObject> = []
    for (let at = start; at < bytes.length;) {
      const type = TYPES[bytes[at]!]
      if (type === undefined || at + 5 > bytes.length) return bad()
      const end = at + 5 + view.getUint32(at + 1)
      if (end > bytes.length) bad()
      objects.push({ type, data: bytes.subarray(at + 5, end) })
      at = end
    }
    const ids = await Promise.all(objects.map(objectId))
    return new Snapshot(commit, new Map(ids.map((id, i) => [id, objects[i]!])), 0, bytes[start - 1] === 1)
  }
}

const through = async (bytes: Uint8Array, transform: CompressionStream | DecompressionStream): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(transform)).arrayBuffer()
  )
