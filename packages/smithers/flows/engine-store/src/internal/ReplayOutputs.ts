/**
 * Which missing files a settled attempt may put back on a later drive.
 * @since 1.0.0
 */

import type { Journal } from "@smthrs/journal"
import type { AttemptStore, RunStore } from "@smthrs/run-store"
import * as Effect from "effect/Effect"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import type { AttemptRef } from "../DurableEngineState.ts"
import { RunState } from "../RunState.ts"
import type * as StepBoundary from "../StepBoundary.ts"
import * as CacheOutputPolicy from "./CacheOutputPolicy.ts"
import * as RetrySource from "./RetrySource.ts"

/**
 * A path is restored only by its final writer. An unknown winner leaves
 * the path untouched, as does a final writer that recorded a removal.
 * @category models
 * @since 1.0.0
 */
export type Owners = ReadonlyMap<string, string | undefined>

const key = ({ stepKeyDigest, attempt }: AttemptRef) => `${stepKeyDigest}:${attempt}`
const recorded = Schema.decodeUnknownOption(Schema.Struct({
  boundary: Schema.Struct({ declaredOutputs: CacheOutputPolicy.Outputs })
}))
const isManifest = Schema.is(CacheOutputPolicy.Outputs)
const decodeState = Schema.decodeUnknownOption(Schema.fromJsonString(RunState))

const claim = (paths: Map<string, Set<string>>, path: string, id: string) => {
  const writers = paths.get(path)
  if (writers === undefined) paths.set(path, new Set([id]))
  else writers.add(id)
}

/** A tree's post-state covers even the files that no longer appear in it. */
const claims = (rows: ReadonlyArray<AttemptStore.Attempt>) => {
  const files = new Map<string, Set<string>>()
  const trees = new Map<string, Set<string>>()
  for (const row of rows) {
    if (row.state !== "succeeded") continue
    const decoded = recorded(row.meta)
    if (Option.isNone(decoded)) continue
    const manifest = decoded.value.boundary.declaredOutputs
    const id = key(row)
    for (const output of manifest.outputs) claim(files, output.path, id)
    for (const tree of manifest.trees ?? []) claim(trees, tree.path, id)
  }
  for (const [path, writers] of files) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const tree = trees.get(path.slice(0, end))
      if (tree !== undefined) {
        for (const writer of tree) writers.add(writer)
      }
    }
  }
  return files
}

/** A retry initially has its source's attempt rows but no completion records of its own. */
const copiedPrefix = (journal: Journal.Service, runs: RunStore.Service, runId: string) =>
  Effect.gen(function*() {
    const state = decodeState((yield* runs.get(runId)).stateJson)
    const retry = Option.isSome(state) ? state.value.retryFrom : undefined
    if (retry === undefined) return []
    if (retry.step === undefined) return yield* RetrySource.finishedAttempts(journal, retry.source)
    const resolved = yield* RetrySource.resolve(journal, retry.source, retry.step)
    return resolved._tag === "Seed" ? resolved.seed.attempts : []
  })

const latest = (writers: Set<string>, positions: Map<string, number>) => {
  let owner: string | undefined
  let last = -Infinity
  for (const id of writers) {
    const position = positions.get(id)
    // Incomplete history cannot authorize either version of this path.
    if (position === undefined) return undefined
    if (position > last) {
      owner = id
      last = position
    }
  }
  return owner
}

/**
 * Resolve shared paths once per round. Distinct outputs need no journal read.
 * Attempt rows are listed by key, and finish clocks can tie or move backwards.
 * Retain only competing writers, so taking rows from the seed can free their payloads.
 * @category constructors
 * @since 1.0.0
 */
export const index = (
  rows: ReadonlyArray<AttemptStore.Attempt>,
  journal: Journal.Service,
  runs: RunStore.Service,
  runId: string
): Effect.Effect<Owners> => {
  const files = claims(rows)
  const ids = new Set<string>()
  for (const [path, writers] of files) {
    if (writers.size === 1) files.delete(path)
    else {
      for (const id of writers) ids.add(id)
    }
  }
  if (files.size === 0) return Effect.succeed(new Map())
  return Effect.gen(function*() {
    const finished = yield* RetrySource.finishedAttempts(journal, runId)
    const positions = new Map(finished.map((ref, i) => [key(ref), i]))
    if (Array.from(ids).some((id) => !positions.has(id))) {
      const prefix = yield* copiedPrefix(journal, runs, runId)
      prefix.forEach((ref, i) => positions.set(key(ref), i - prefix.length))
    }
    return positions
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("replay output order unavailable", { runId, code: error.code }).pipe(
        Effect.as(new Map<string, number>())
      )
    ),
    Effect.map((positions) => {
      const owners = new Map<string, string | undefined>()
      for (const [path, writers] of files) owners.set(path, latest(writers, positions))
      return owners
    })
  )
}

/**
 * Dispatches outside a seeded round, including point-read adapters.
 * @category constructors
 * @since 1.0.0
 */
export const read = (
  attempts: AttemptStore.Service,
  journal: Journal.Service,
  runs: RunStore.Service,
  runId: string
) =>
  Effect.gen(function*() {
    if (attempts.listRun !== undefined) {
      const listed = yield* attempts.listRun(runId).pipe(Effect.option)
      if (Option.isSome(listed)) return yield* index(listed.value, journal, runs, runId)
    }
    const rows: Array<AttemptStore.Attempt> = []
    const prefix = yield* copiedPrefix(journal, runs, runId)
    const finished = yield* RetrySource.finishedAttempts(journal, runId)
    const seen = new Set<string>()
    for (const ref of [...prefix, ...finished]) {
      if (seen.has(key(ref))) continue
      seen.add(key(ref))
      const row = yield* attempts.get({ ...ref, runId })
      if (Option.isSome(row)) rows.push(row.value)
    }
    return yield* index(rows, journal, runs, runId)
  })

/**
 * Narrow only the temporary restoration manifest. The complete original
 * evidence still controls admission, publication and corruption handling.
 * @category combinators
 * @since 1.0.0
 */
export const select = (owners: Owners, attempt: AttemptRef, evidence: StepBoundary.BoundaryEvidence) => {
  const manifest = evidence.declaredOutputs
  if (owners.size === 0 || !isManifest(manifest)) return evidence
  const id = key(attempt)
  const outputs = manifest.outputs.filter(({ path }) => !owners.has(path) || owners.get(path) === id)
  return { ...evidence, declaredOutputs: { ...manifest, outputs } }
}
