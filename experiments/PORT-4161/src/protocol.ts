// The two requests of git's smart HTTP protocol v2 that a snapshot needs, over web `fetch`. The remote may be any URL
// that forwards to a git server: in Smithers it is a host route that calls `GitProxy.uploadPack`, which adds the
// Code Storage credential, so none ever reaches the browser.

export type SnapshotErrorCode =
  | "transport"
  | "refused"
  | "unsupported"
  | "invalid_response"
  | "too_large"
  | "corrupt"
  | "invalid_argument"

/** A typed failure. `status` is the HTTP status of a refusal. The server's own text is never copied. */
export class SnapshotError extends Error {
  override readonly name = "SnapshotError"
  readonly code: SnapshotErrorCode
  readonly status: number | undefined
  constructor(code: SnapshotErrorCode, message: string, status?: number) {
    super(message)
    this.code = code
    this.status = status
  }
}

export interface Remote {
  /** The repository's URL, without `/info/refs`. */
  readonly url: string
  readonly fetch: (url: string, init: RequestInit) => Promise<Response>
}

/** What the server can do, read once per remote. */
export interface Capabilities {
  readonly filter: boolean
}

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const packet = (text: string): string => (encoder.encode(text).length + 5).toString(16).padStart(4, "0") + text + "\n"

/** Buffers a response body so that exact lengths can be read from it. */
class Reader {
  readonly #source: ReadableStreamDefaultReader<Uint8Array>
  #chunk: Uint8Array = new Uint8Array(0)
  constructor(body: ReadableStream<Uint8Array>) {
    this.#source = body.getReader()
  }
  async #more(): Promise<boolean> {
    let next
    try {
      next = await this.#source.read()
    } catch {
      throw new SnapshotError("transport", "the response broke off")
    }
    if (next.done) return false
    this.#chunk = next.value
    return true
  }
  /** Exactly `n` bytes, or undefined when the body ended cleanly before the first of them. */
  async take(n: number): Promise<Uint8Array | undefined> {
    if (this.#chunk.length >= n) {
      const head = this.#chunk.subarray(0, n)
      this.#chunk = this.#chunk.subarray(n)
      return head
    }
    const out = new Uint8Array(n)
    let filled = 0
    while (filled < n) {
      if (this.#chunk.length === 0 && !(await this.#more())) {
        if (filled === 0) return undefined
        throw new SnapshotError("transport", "the response broke off")
      }
      const part = this.#chunk.subarray(0, n - filled)
      out.set(part, filled)
      filled += part.length
      this.#chunk = this.#chunk.subarray(part.length)
    }
    return out
  }
  cancel(): void {
    this.#source.cancel().catch(() => undefined)
  }
}

type Packet = Uint8Array | "flush" | "delimiter" | "end"

const readPacket = async (reader: Reader): Promise<Packet> => {
  const header = await reader.take(4)
  if (header === undefined) return "end"
  const hex = decoder.decode(header)
  const length = /^[0-9a-f]{4}$/i.test(hex) ? parseInt(hex, 16) : -1
  if (length === 0) return "flush"
  if (length === 1) return "delimiter"
  if (length < 4) throw new SnapshotError("invalid_response", "not a packet line")
  if (length === 4) return new Uint8Array(0)
  const body = await reader.take(length - 4)
  if (body === undefined) throw new SnapshotError("transport", "the response broke off")
  return body
}

const line = (value: Packet): string => typeof value === "string" ? value : decoder.decode(value).replace(/\n$/, "")

const request = async (remote: Remote, path: string, init: RequestInit): Promise<Reader> => {
  let response: Response
  try {
    // A credential or a repository must not follow a redirect to another origin.
    response = await remote.fetch(`${remote.url.replace(/\/+$/, "")}${path}`, { redirect: "manual", ...init })
  } catch {
    throw new SnapshotError("transport", "no answer")
  }
  if (!response.ok || response.body === null) {
    response.body?.cancel().catch(() => undefined)
    throw new SnapshotError("refused", "the remote refused", response.status)
  }
  return new Reader(response.body)
}

export const capabilities = async (remote: Remote, signal?: AbortSignal): Promise<Capabilities> => {
  const reader = await request(remote, "/info/refs?service=git-upload-pack", {
    headers: { "git-protocol": "version=2" },
    ...(signal === undefined ? {} : { signal })
  })
  const lines: Array<string> = []
  let version2 = false
  for (;;) {
    const next = await readPacket(reader)
    if (next === "end") break
    if (next === "flush") {
      // A server may send the service banner and its own flush first.
      if (version2) break
      continue
    }
    const text = line(next)
    if (text === "version 2") version2 = true
    else lines.push(text)
    if (lines.length > 100) break
  }
  reader.cancel()
  const fetchLine = lines.find((text) => text === "fetch" || text.startsWith("fetch="))
  if (!version2 || fetchLine === undefined) throw new SnapshotError("unsupported", "the remote lacks protocol v2")
  const features = fetchLine.slice("fetch=".length).split(" ")
  if (!features.includes("shallow")) throw new SnapshotError("unsupported", "the remote lacks shallow fetch")
  if (lines.some((text) => text.startsWith("object-format=") && text !== "object-format=sha1")) {
    throw new SnapshotError("unsupported", "only SHA-1 repositories")
  }
  return { filter: features.includes("filter") }
}

export interface FetchPackOptions {
  readonly want: string
  /** A commit whose whole tree the client holds: the answer may leave out what that tree has. */
  readonly have?: string | undefined
  /** Accept deltas whose base is an object of `have`. */
  readonly thin: boolean
  /** Leave out files over this many bytes. Needs the server's `filter`. */
  readonly blobLimit?: number | undefined
  readonly maxPackBytes: number
  readonly signal?: AbortSignal | undefined
}

/** One commit's pack: the commit, its trees and its files, without history. */
export const fetchPack = async (remote: Remote, options: FetchPackOptions): Promise<Uint8Array> => {
  const args = [
    "no-progress",
    "ofs-delta",
    ...(options.thin ? ["thin-pack"] : []),
    `want ${options.want}`,
    ...(options.have === undefined ? [] : [`shallow ${options.have}`]),
    "deepen 1",
    ...(options.blobLimit === undefined ? [] : [`filter blob:limit=${options.blobLimit + 1}`]),
    ...(options.have === undefined ? [] : [`have ${options.have}`]),
    "done"
  ]
  const reader = await request(remote, "/git-upload-pack", {
    method: "POST",
    headers: {
      "git-protocol": "version=2",
      "content-type": "application/x-git-upload-pack-request",
      accept: "application/x-git-upload-pack-result"
    },
    body: `${packet("command=fetch")}0001${args.map(packet).join("")}0000`,
    ...(options.signal === undefined ? {} : { signal: options.signal })
  })
  try {
    for (;;) {
      const next = await readPacket(reader)
      if (next === "end") throw new SnapshotError("invalid_response", "no pack")
      const text = line(next)
      if (text.startsWith("ERR ")) throw new SnapshotError("refused", "the remote refused the fetch")
      if (text === "packfile") break
    }
    const parts: Array<Uint8Array> = []
    let total = 0
    for (;;) {
      const next = await readPacket(reader)
      if (next === "flush") break
      if (next === "end") throw new SnapshotError("transport", "the pack broke off")
      if (typeof next === "string" || next.length === 0) throw new SnapshotError("invalid_response", "not side-band")
      if (next[0] === 2) continue
      if (next[0] !== 1) throw new SnapshotError("refused", "the remote stopped the pack")
      total += next.length - 1
      if (total > options.maxPackBytes) throw new SnapshotError("too_large", "the pack is over its limit")
      parts.push(next.subarray(1))
    }
    const pack = new Uint8Array(total)
    let at = 0
    for (const part of parts) {
      pack.set(part, at)
      at += part.length
    }
    return pack
  } catch (error) {
    reader.cancel()
    throw error
  }
}
