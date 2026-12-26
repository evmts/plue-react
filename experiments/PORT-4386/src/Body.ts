/**
 * One response body that outlives its connections.
 *
 * A body is a sequence of whole records (NDJSON lines, SSE frames). A cut may land on any byte, so the reader keeps
 * only whole records, remembers its place after the last one, and reopens the rest from there. Everything above this
 * module sees one uninterrupted body.
 */
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Effect from "effect/Effect"
import * as Stream from "effect/Stream"
import type { HttpClientError } from "effect/http/HttpClientError"
import type { HttpClientResponse } from "effect/http/HttpClientResponse"

/**
 * The identity of one model call. A durable caller provides its step key and attempt, so a process that died comes back
 * to the same call. Unset, a call is identified by its own request id, which survives cuts but not the process.
 */
export const CallId: Context.Reference<string | undefined> = Context.Reference<string | undefined>("port-4386/CallId", {
  defaultValue: () => undefined
})

const none = new Uint8Array(0)

/** Holds back a partial record until the rest of it arrives. */
export class Records {
  private rest: Uint8Array = none
  private readonly end: (bytes: Uint8Array) => number
  constructor(end: (bytes: Uint8Array) => number) {
    this.end = end
  }
  /** The whole records `chunk` completes. */
  push(chunk: Uint8Array): Uint8Array {
    const joined = this.rest.length === 0 ? chunk : Buffer.concat([this.rest, chunk])
    const end = this.end(joined)
    this.rest = end === joined.length ? none : joined.slice(end)
    return joined.subarray(0, end)
  }
  /** Forgets a partial record: the reopened body starts with it again. */
  cut(): void {
    this.rest = none
  }
}

/** Where the last whole line of `bytes` ends. */
export const lineEnd = (bytes: Uint8Array): number => bytes.lastIndexOf(10) + 1

/** Where the last whole SSE frame of `bytes` ends: after a blank line, with LF or CRLF. */
export const frameEnd = (bytes: Uint8Array): number => {
  for (let at = bytes.lastIndexOf(10); at > 0; at = bytes.lastIndexOf(10, at - 1)) {
    if (bytes[at - 1] === 10 || (bytes[at - 1] === 13 && bytes[at - 2] === 10)) return at + 1
  }
  return 0
}

/** Each line of `bytes`, its newline included. */
export function* linesOf(bytes: Uint8Array): Generator<Uint8Array> {
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(10, start)
    const next = newline === -1 ? bytes.length : newline + 1
    yield bytes.subarray(start, next)
    start = next
  }
}

const latin1 = new TextDecoder("latin1")

/** Whether an NDJSON line is `ModelProxy`'s terminal line: the answer is complete. */
export const isTerminal = (line: Uint8Array): boolean =>
  /^\{"type":"(end|error)"/.test(latin1.decode(line.subarray(0, 16)))

/** The pause before reopening again without having heard anything since the last time. */
export const pauseMs = (tries: number): number =>
  tries <= 1 ? 0 : Math.min(50 * 2 ** (tries - 2), 2_000) * (0.5 + Math.random() / 2)

type Bytes = Stream.Stream<Uint8Array, HttpClientError>

export interface Options {
  /** Takes bytes as they arrive and returns the ones to pass on: whole records only. */
  readonly accept: (chunk: Uint8Array) => Uint8Array
  /** The answer's last record was accepted. */
  readonly ended: () => boolean
  /** Opens the rest of the answer, once. `undefined` when nobody holds it any more. */
  readonly reopen: Effect.Effect<Bytes | undefined, HttpClientError>
  /** Runs, detached, when the reader stops before the end. Not when the link is given up: it may still come back. */
  readonly stopped: Effect.Effect<unknown, unknown>
  /** How long to keep reopening without hearing a byte. */
  readonly windowMs: number
  /** How long an open connection may say nothing before it counts as cut. Unset: forever. */
  readonly silenceMs?: number | undefined
}

/** `first`, then as many reopened bodies as it takes. A body that ends early and a broken socket are the same cut. */
export const uninterrupted = (first: Bytes, options: Options): Bytes =>
  Stream.unwrap(Effect.map(Clock.currentTimeMillis, (startedAt) => {
    let heardAt = startedAt
    let tries = 0
    let lost = false
    let cause: HttpClientError | undefined
    const attach = (bytes: Bytes): Bytes =>
      (options.silenceMs === undefined ? bytes : Stream.timeout(bytes, options.silenceMs)).pipe(
        Stream.mapEffect((chunk) =>
          Effect.map(Clock.currentTimeMillis, (now) => {
            heardAt = now
            tries = 0
            return options.accept(chunk)
          })
        ),
        Stream.filter((chunk) => chunk.length > 0),
        Stream.catch((error) => {
          cause = error
          return Stream.empty
        }),
        Stream.concat(Stream.suspend(() => options.ended() ? Stream.empty : Stream.unwrap(again)))
      )
    const again: Effect.Effect<Bytes> = Effect.gen(function*() {
      tries += 1
      if ((yield* Clock.currentTimeMillis) - heardAt > options.windowMs) return gaveUp()
      yield* Effect.sleep(pauseMs(tries))
      const opened = yield* Effect.result(options.reopen)
      if (opened._tag === "Success") return opened.success === undefined ? gaveUp() : attach(opened.success)
      cause = opened.failure
      return Stream.unwrap(again)
    })
    const gaveUp = (): Bytes => {
      lost = true
      return cause === undefined ? Stream.empty : Stream.fail(cause)
    }
    return Stream.onExit(attach(first), () =>
      options.ended() || lost ? Effect.void : Effect.asVoid(Effect.forkDetach(Effect.ignore(options.stopped))))
  }))

/** `response` with another body. Status, headers and everything else still read from the original. */
export const withBody = (response: HttpClientResponse, stream: Bytes): HttpClientResponse =>
  Object.create(response, { stream: { value: stream } }) as HttpClientResponse
