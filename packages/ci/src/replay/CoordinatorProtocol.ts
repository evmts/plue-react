/**
 * Framed NDJSON wire protocol, credential extraction, and warm part accounting for the warm Smithers coordinator.
 *
 * @since 1.0.0
 */

import { randomBytes } from "node:crypto"
import type { Parts, TargetResult } from "../contract/RunRecord.vibe"

/**
 * Maximum single protocol frame size accepted from a coordinator process.
 *
 * @category constants
 * @since 1.0.0
 */
export const maxFrameBytes = 4 * 1024 * 1024

/**
 * Request frames sent from the coordinator client to the worker.
 *
 * @category models
 * @since 1.0.0
 */
export type CoordinatorRequest =
  | { readonly type: "hello"; readonly tag: string }
  | {
    readonly type: "run"
    readonly id: string
    readonly cwd: string
    readonly args: ReadonlyArray<string>
    readonly env: Readonly<Record<string, string>>
    readonly cacheUrl?: string | undefined
    readonly cacheToken?: string | undefined
    readonly outputMode: "all" | "stdout"
    readonly strictGenerated?: boolean | undefined
  }
  | { readonly type: "cancel"; readonly id: string }
  | { readonly type: "shutdown" }

/**
 * Event frames emitted from the coordinator worker back to the client.
 *
 * @category models
 * @since 1.0.0
 */
export type CoordinatorEvent =
  | { readonly tag: string; readonly type: "ready"; readonly pid: number }
  | {
    readonly tag: string
    readonly type: "chunk"
    readonly id: string
    readonly stream: "stdout" | "stderr"
    readonly data: string
  }
  | {
    readonly tag: string
    readonly type: "done"
    readonly id: string
    readonly exitCode: number
    readonly dispatchMs: number
    readonly durationMs: number
  }
  | { readonly tag: string; readonly type: "error"; readonly id?: string | undefined; readonly message: string }

/**
 * Encodes a request frame as a single newline-delimited JSON line.
 *
 * @throws {never}
 * @category protocol
 * @since 1.0.0
 */
export const encodeFrame = (frame: CoordinatorRequest): string => `${JSON.stringify(frame)}\n`

/**
 * Parses and validates one newline-delimited JSON event frame against the
 * session's secret `expectedTag`. Returns `undefined` for malformed or
 * unauthenticated lines.
 *
 * @throws {never}
 * @category protocol
 * @since 1.0.0
 */
export const parseCoordinatorEvent = (line: string, expectedTag: string): CoordinatorEvent | undefined => {
  if (line === "" || Buffer.byteLength(line, "utf8") > maxFrameBytes) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(line)
  } catch {
    return undefined
  }
  if (typeof parsed !== "object" || parsed === null) return undefined
  const record = parsed as Record<string, unknown>
  if (record["tag"] !== expectedTag) return undefined
  const kind = record["type"]
  if (kind === "ready" && typeof record["pid"] === "number" && Number.isInteger(record["pid"]) && record["pid"] > 0) {
    return { tag: expectedTag, type: "ready", pid: record["pid"] }
  }
  if (
    kind === "chunk" &&
    typeof record["id"] === "string" &&
    (record["stream"] === "stdout" || record["stream"] === "stderr") &&
    typeof record["data"] === "string"
  ) {
    return { tag: expectedTag, type: "chunk", id: record["id"], stream: record["stream"], data: record["data"] }
  }
  if (
    kind === "done" &&
    typeof record["id"] === "string" &&
    typeof record["exitCode"] === "number" &&
    Number.isInteger(record["exitCode"]) &&
    typeof record["dispatchMs"] === "number" &&
    Number.isFinite(record["dispatchMs"]) &&
    record["dispatchMs"] >= 0 &&
    typeof record["durationMs"] === "number" &&
    Number.isFinite(record["durationMs"]) &&
    record["durationMs"] >= 0
  ) {
    return {
      tag: expectedTag,
      type: "done",
      id: record["id"],
      exitCode: record["exitCode"],
      dispatchMs: record["dispatchMs"],
      durationMs: record["durationMs"]
    }
  }
  if (
    kind === "error" &&
    typeof record["message"] === "string" &&
    (record["id"] === undefined || typeof record["id"] === "string")
  ) {
    return {
      tag: expectedTag,
      type: "error",
      ...(record["id"] === undefined ? {} : { id: record["id"] }),
      message: record["message"]
    }
  }
  return undefined
}

/**
 * Incrementally splits UTF-8 chunks into lines with a hard byte bound per line.
 * Returns `false` when a single line exceeds `limit` bytes.
 *
 * @throws {never}
 * @category protocol
 * @since 1.0.0
 */
export const createLineSplitter = (
  onLine: (line: string) => void,
  limit: number = maxFrameBytes
): { readonly push: (chunk: string) => boolean; readonly flush: () => void } => {
  // Rejection is terminal. The reader still calls flush on exit, even after rejecting a chunk.
  let buffered: string | undefined = ""
  const reject = () => {
    buffered = undefined
    return false
  }
  const payload = (raw: string) => raw.endsWith("\r") ? raw.slice(0, -1) : raw
  return {
    push: (chunk: string): boolean => {
      if (buffered === undefined) return false
      buffered += chunk
      while (true) {
        const newline = buffered.indexOf("\n")
        // A final CR may be the first half of CRLF. If followed by data, count it on the next push.
        if (newline < 0) return Buffer.byteLength(payload(buffered), "utf8") <= limit || reject()
        const raw = buffered.slice(0, newline)
        buffered = buffered.slice(newline + 1)
        const line = payload(raw)
        if (Buffer.byteLength(line, "utf8") > limit) return reject()
        onLine(line)
      }
    },
    flush: (): void => {
      if (buffered) {
        const line = payload(buffered)
        buffered = ""
        onLine(line)
      }
    }
  }
}

const round1 = (ms: number): number => Math.round(ms * 10) / 10

/**
 * Populates warm-run `start` and `plan` timings when a persistent coordinator
 * handles a second or later run where `Parts.beforeRun` already ran once in
 * the process. Preserves existing timings untouched when `start` is present.
 *
 * @throws {never}
 * @category measuring
 * @since 1.0.0
 */
export const enrichWarmParts = (
  parts: Parts | undefined,
  results: ReadonlyArray<TargetResult>,
  dispatchMs: number,
  durationMs: number
): Parts => {
  if (parts !== undefined && parts.ms["start"] !== undefined) return parts
  const base = parts ?? { ms: {} }
  const existingRun = Object.values(base.ms).reduce((sum, ms) => sum + ms, 0)
  const existingTargets = results.reduce(
    (sum, item) => sum + Object.values(item.parts?.ms ?? {}).reduce((inner, ms) => inner + ms, 0),
    0
  )
  const startMs = Math.max(0.1, round1(Math.max(0, dispatchMs)))
  const planMs = Math.max(0, round1(durationMs - startMs - existingRun - existingTargets))
  return {
    ...base,
    ms: {
      ...base.ms,
      start: startMs,
      plan: planMs
    }
  }
}

/**
 * Separates remote-cache credentials from an environment map so they are never
 * placed in a coordinator's process environment or inherited by targets.
 *
 * @throws {never}
 * @category environment
 * @since 1.0.0
 */
export const extractCacheCredentials = (
  environment: Readonly<Record<string, string | undefined>>,
  overrideToken?: string | undefined
): {
  readonly env: Readonly<Record<string, string>>
  readonly cacheUrl: string | undefined
  readonly cacheToken: string | undefined
} => {
  const env: Record<string, string> = {}
  let cacheUrl: string | undefined = undefined
  let cacheToken: string | undefined = overrideToken
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue
    if (key === "SMITHERS_CACHE_URL") {
      cacheUrl = value
      continue
    }
    if (key === "SMITHERS_CACHE_TOKEN") {
      if (cacheToken === undefined) cacheToken = value
      continue
    }
    env[key] = value
  }
  return { env, cacheUrl, cacheToken }
}

/**
 * Generates a random 128-bit hexadecimal session tag authenticating a pipe
 * coordinator's frames.
 *
 * @throws {never}
 * @category protocol
 * @since 1.0.0
 */
export const workerTag = (): string => randomBytes(16).toString("hex")
