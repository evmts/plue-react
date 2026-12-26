/**
 * Puts a durable log between a `ModelProxy.serve` handler and its callers.
 *
 * The handler's NDJSON body is appended to one file per call, and every caller reads that file from a byte offset. So
 * the call belongs to the log, not to a connection: a caller that drops off costs nothing, any number of callers can
 * attach, and a restarted host finds what the last one wrote. The log is never rewritten. An answer that cannot be
 * continued exactly is followed by a `retry` event, which every `ModelEvent` fold already reads as "start over".
 *
 * A caller opts in with the `x-smithers-resume` header. Without it the handler answers exactly as it does today.
 */
import { ModelProxy } from "@smthrs/model"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { isTerminal, lineEnd, linesOf, Records } from "./Body.ts"

/** Sent by a caller that can resume, with the offset it wants next; echoed by a host that can serve it. */
export const resumeHeader = "x-smithers-resume"

/** A line between host and caller alone: this link is up. The caller drops it, so it never looks like a live model. */
const linkAlive = Buffer.from("#\n")
const linkAliveMs = 1_000
const blank = Buffer.from("\n")

/** Marks an id this host derived. `serve` never receives one that a caller made up. */
const mark = "log."

const sha256 = (...parts: ReadonlyArray<string | Uint8Array>): string => {
  const hash = createHash("sha256")
  for (const part of parts) hash.update(part)
  return hash.digest("hex")
}

const headerOf = (digest: string): Buffer => Buffer.from(`{"request":"${digest}"}\n`)
const headerBytes = headerOf(sha256("")).length

const withoutTiming = (line: Uint8Array): string | undefined => {
  const text = Buffer.from(line).toString()
  if (!text.startsWith("{\"type\":\"settle\"")) return undefined
  const { timing: _timing, ...settle } = JSON.parse(text)
  return JSON.stringify(settle)
}

/** One call's file: a header naming the request, then the answer's lines. */
class CallLog {
  readonly digest: string
  size = 0
  sealed = false
  /** Set while this process runs the call; stops it. */
  stop: (() => void) | undefined
  /** Counts the times the model showed it is alive without saying anything. */
  beats = 0
  readers = 0
  /** Stops a call nobody reads. */
  abandon: ReturnType<typeof setTimeout> | undefined
  private readonly fd: number
  private readonly waiting = new Set<() => void>()
  // The answer the log holds now starts here, after the last retry.
  private answerAt = 0
  private retries = 0
  // What an earlier run logged of that answer, still to be matched by the run that repeats it.
  private before: Buffer = Buffer.alloc(0)
  private matched = 0

  private constructor(fd: number, digest: string) {
    this.fd = fd
    this.digest = digest
  }

  static create(path: string, digest: string): CallLog {
    const fd = fs.openSync(path, "w+")
    fs.writeSync(fd, headerOf(digest))
    return new CallLog(fd, digest)
  }

  /** Reads back what is on disk. A torn last line is cut off: no caller was ever told it is whole. */
  static open(path: string): CallLog | undefined {
    if (!fs.existsSync(path)) return undefined
    const bytes = fs.readFileSync(path)
    const digest = /^\{"request":"([0-9a-f]{64})"\}\n/.exec(bytes.toString("latin1", 0, headerBytes))?.[1]
    if (digest === undefined) return undefined
    const log = new CallLog(fs.openSync(path, "r+"), digest)
    const whole = bytes.subarray(headerBytes, Math.max(headerBytes, lineEnd(bytes)))
    log.size = whole.length
    if (headerBytes + whole.length < bytes.length) fs.ftruncateSync(log.fd, headerBytes + whole.length)
    let at = 0
    for (const line of linesOf(whole)) {
      at += line.length
      if (isTerminal(line)) log.sealed = true
      if (!Buffer.from(line.subarray(0, 15)).equals(Buffer.from("{\"type\":\"retry\""))) continue
      log.answerAt = at
      log.retries += 1
    }
    return log
  }

  /** Before a run: what is logged of the current answer must be repeated exactly, or be retried. */
  rerun(): void {
    this.before = Buffer.alloc(this.size - this.answerAt)
    fs.readSync(this.fd, this.before, 0, this.before.length, headerBytes + this.answerAt)
    this.matched = 0
  }

  /**
   * Appends what a run says. While it repeats what an earlier run already logged, nothing is written; the first line
   * that differs is another answer, so the log says `retry` and holds the new answer from its start.
   */
  write(bytes: Uint8Array): void {
    const out: Array<Uint8Array> = []
    for (const line of linesOf(bytes)) {
      if (line.length === 1) {
        this.beats += 1
        continue
      }
      if (this.matched < this.before.length) {
        const next = this.before.subarray(this.matched, this.before.indexOf(10, this.matched) + 1)
        if (next.equals(line) || (withoutTiming(next) ?? "") === withoutTiming(line)) {
          this.matched += next.length
          continue
        }
        this.retries += 1
        const retry = Buffer.from(
          `{"type":"retry","attempt":${this.retries + 1},"code":"interrupted","delayMillis":0}\n`
        )
        this.answerAt = this.size + retry.length
        out.push(retry, this.before.subarray(0, this.matched))
        this.before = Buffer.alloc(0)
      }
      out.push(line)
      if (isTerminal(line)) this.sealed = true
    }
    const appended = Buffer.concat(out)
    // In the page cache before any caller can read it, so a host that is killed never forgets what it has said.
    for (let at = 0; at < appended.length;) {
      at += fs.writeSync(this.fd, appended, at, appended.length - at, headerBytes + this.size + at)
    }
    this.size += appended.length
    this.changed()
  }

  read(offset: number): Uint8Array {
    const bytes = new Uint8Array(Math.min(this.size - offset, 65_536))
    return bytes.subarray(0, fs.readSync(this.fd, bytes, 0, bytes.length, headerBytes + offset))
  }

  changed(): void {
    for (const wake of this.waiting) wake()
  }

  /** Resolves on the next change, or after `ms`. */
  change(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        this.waiting.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      this.waiting.add(wake)
    })
  }

  close(): void {
    fs.closeSync(this.fd)
  }
}

export interface HostOptions {
  /** Where logs live. It holds answers, so it needs the protection and retention of a transcript. */
  readonly dir: string
  /** A `ModelProxy.serve` handler; `prepare`'s `admission.requestId` names the call durably. */
  readonly handler: (request: Request) => Promise<Response>
  /** Who is asking. A caller only ever reaches calls of the same principal. */
  readonly principal: (request: Request) => string
  /** How long a call nobody reads keeps running: 2 minutes unless set. */
  readonly abandonMs?: number | undefined
}

export const makeHost = (options: HostOptions): (request: Request) => Promise<Response> => {
  const calls = new Map<string, CallLog>()
  const starting = new Map<string, Promise<unknown>>()

  /** The call's log, reopened from disk when nothing here holds it. */
  const find = (id: string): CallLog | undefined => {
    const found = calls.get(id) ?? CallLog.open(`${options.dir}/${id}.log`)
    if (found !== undefined) calls.set(id, found)
    return found
  }
  const release = (id: string, log: CallLog): void => {
    if (log.readers > 0 || log.stop !== undefined || calls.get(id) !== log) return
    calls.delete(id)
    log.close()
  }

  const cancel = (id: string, log: CallLog): void => {
    if (log.stop === undefined || log.sealed) return
    log.stop()
    log.write(Buffer.from("{\"type\":\"error\",\"code\":\"transport\",\"message\":\"The call was cancelled.\"}\n"))
    release(id, log)
  }

  const run = async (id: string, log: CallLog, body: ReadableStream<Uint8Array>): Promise<void> => {
    const reader = body.getReader()
    log.stop = () => {
      log.stop = undefined
      reader.cancel().catch(() => {})
    }
    log.rerun()
    const records = new Records(lineEnd)
    try {
      for (let next = await reader.read(); !next.done && log.stop !== undefined; next = await reader.read()) {
        const whole = records.push(next.value)
        if (whole.length > 0) log.write(whole)
      }
    } catch { /* a handler that broke leaves an unsealed log, and its callers ask again */ }
    log.stop = undefined
    log.changed()
    release(id, log)
  }

  const tail = (id: string, log: CallLog, from: number, requestId: string): Response => {
    let offset = from
    let beats = log.beats
    log.readers += 1
    clearTimeout(log.abandon)
    let left = false
    const leave = () => {
      if (left) return
      left = true
      log.readers -= 1
      release(id, log)
      if (log.readers > 0 || log.stop === undefined) return
      log.abandon = setTimeout(() => cancel(id, log), options.abandonMs ?? 120_000)
      log.abandon.unref()
    }
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        for (;;) {
          if (left) return
          if (offset < log.size) {
            const bytes = log.read(offset)
            offset += bytes.length
            return controller.enqueue(bytes)
          }
          if (log.sealed || log.stop === undefined) {
            leave()
            return controller.close()
          }
          // The offset is at a line break here, so a line between lines never splits one.
          if (beats !== log.beats) {
            beats = log.beats
            return controller.enqueue(new Uint8Array(blank))
          }
          const { size } = log
          await log.change(linkAliveMs)
          if (!left && size === log.size && beats === log.beats && !log.sealed && log.stop !== undefined) {
            return controller.enqueue(new Uint8Array(linkAlive))
          }
        }
      },
      cancel: leave
    })
    return new Response(body, {
      headers: {
        "content-type": ModelProxy.contentType,
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        [ModelProxy.requestIdHeader]: requestId,
        [resumeHeader]: "1"
      }
    })
  }

  const refuse = (status: number, message: string): Response =>
    Response.json({ code: status === 404 ? "transport" : "invalid_request", message }, { status })

  /** Runs the handler for a call that is not running here. Answers its refusal, or nothing once the log is live. */
  const start = async (id: string, request: Request, digest: string, body: Uint8Array<ArrayBuffer>) => {
    const headers = new Headers(request.headers)
    headers.set(ModelProxy.requestIdHeader, id)
    headers.delete(resumeHeader)
    const response = await options.handler(new Request(request.url, { method: "POST", headers, body }))
    if (response.status !== 200 || response.body === null) return response
    const log = find(id) ?? CallLog.create(`${options.dir}/${id}.log`, digest)
    calls.set(id, log)
    void run(id, log, response.body)
    return undefined
  }

  return async (request) => {
    const resume = request.headers.get(resumeHeader)
    const requestId = request.headers.get(ModelProxy.requestIdHeader) ?? ""
    if (resume === null) {
      if (!requestId.startsWith(mark)) return options.handler(request)
      const headers = new Headers(request.headers)
      headers.delete(ModelProxy.requestIdHeader)
      return options.handler(new Request(request, { headers }))
    }
    const offset = Number(resume)
    if (!Number.isSafeInteger(offset) || offset < 0 || requestId === "") {
      return refuse(400, "Name the call and an offset.")
    }
    const id = mark + sha256(options.principal(request), "\n", requestId)
    const body = request.method === "POST" ? new Uint8Array(await request.arrayBuffer()) : undefined
    while (starting.has(id)) await starting.get(id)
    // Nothing below waits before it reads or claims the call, so two callers never both start it.
    const log = find(id)
    try {
      if (request.method === "DELETE") {
        if (log !== undefined) cancel(id, log)
        return new Response(null, { status: 204 })
      }
      const digest = body === undefined ? undefined : sha256(body)
      if (log !== undefined && digest !== undefined && log.digest !== digest) {
        return refuse(409, "This id names another request.")
      }
      if (log !== undefined && (log.sealed || log.stop !== undefined)) {
        return offset > log.size
          ? refuse(409, "The log is shorter than that offset.")
          : tail(id, log, offset, requestId)
      }
      if (body === undefined || digest === undefined) return refuse(404, "Send the request again.")
      const started = start(id, request, digest, body).finally(() => starting.delete(id))
      starting.set(id, started.catch(() => {}))
      const refused = await started
      if (refused !== undefined) return refused
      const live = find(id)
      return live === undefined || offset > live.size
        ? refuse(409, "The log is shorter than that offset.")
        : tail(id, live, offset, requestId)
    } finally {
      const held = calls.get(id)
      if (held !== undefined) release(id, held)
    }
  }
}
