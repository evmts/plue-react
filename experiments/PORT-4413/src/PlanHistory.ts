/**
 * Every plan a flow ever recorded, kept by what changed.
 *
 * `PlanStore` answers one question: give me the whole plan with this id. This
 * service answers the ones a reviewer has: what changed since the plan I
 * approved, and when did this step last change. It reads only the parts of
 * two plans that differ, checks the hash of everything it reads, and stores
 * only the parts no earlier plan already holds.
 *
 * A `receipt` names one recorded generation and commits to all of it. An
 * approval that keeps the receipt beside the plan digest makes every later
 * answer checkable without rebuilding the plan. `restore` is the full check
 * against the plan digest itself, through the compiler's own `Plan.verify`.
 */
import * as DurableWriter from "@smthrs/database/DurableWriter"
import * as PlanStore from "@smthrs/plan-store/PlanStore"
import * as Plan from "@smthrs/plan/Plan"
import * as Clock from "effect/Clock"
import * as Context from "effect/Context"
import * as Digest from "effect/crypto/Digest"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Option from "effect/Option"
import * as Schema from "effect/Schema"
import * as SqlClient from "effect/sql/SqlClient"
import * as Attribution from "./internal/Attribution.ts"
import * as Codec from "./internal/Codec.ts"
import * as Pairing from "./internal/Pairing.ts"

/** Why a history operation failed. */
export class PlanHistoryError extends Schema.TaggedError<PlanHistoryError>()("PlanHistoryError", {
  code: Schema.Literals(["invalid_plan", "conflict", "not_found", "decode_failed", "persistence_failed"]),
  message: Schema.String,
  cause: Schema.optional(Schema.Unknown)
}) {}

/** One recorded generation of one plan. */
export interface Version {
  /** Commits to the plan's identity, digests and every node. */
  readonly receipt: string
  readonly flow: string
  /** Position in the flow's history, from 0. */
  readonly seq: number
  readonly planId: string
  readonly generation: number
  readonly baseDigest: string
  readonly digest: string
  readonly nodes: number
  readonly createdAtMs: number
}

/** A step whose key moved. */
export interface Rekeyed {
  readonly id: string
  readonly from: string
  readonly to: string
  /** `PlanDiff`'s field labels. On cascaded steps, present only when asked for. */
  readonly changed?: ReadonlyArray<string>
}

/** A step with the same key whose approved scheduling or spelling changed. */
export interface Adjusted {
  readonly id: string
  readonly changed: ReadonlyArray<string>
}

/** What changed between two recorded plans. Ids are the newer plan's, except in `removed`. */
export interface Comparison {
  readonly from: Version
  readonly to: Version
  /** Both plans hold the same nodes in the same order; only their identity can differ. */
  readonly identical: boolean
  readonly added: ReadonlyArray<string>
  readonly removed: ReadonlyArray<string>
  /** Steps somebody changed. */
  readonly edited: ReadonlyArray<Rekeyed>
  /**
   * Steps nobody changed, whose key moved because something upstream did. The
   * engine runs them again unless the upstream output comes out equal.
   */
  readonly cascaded: ReadonlyArray<Rekeyed>
  /**
   * Steps whose only change is a function identity that lasts one process: the
   * same source, planned again. What the function closes over is not in either
   * plan, so this cannot say it is the same step. `Node.capture` settles it.
   */
  readonly reissued: ReadonlyArray<Rekeyed>
  readonly adjusted: ReadonlyArray<Adjusted>
  readonly moved: ReadonlyArray<{ readonly id: string; readonly from: string }>
  readonly reordered: boolean
  /** Steps whose key did not move, moved and adjusted ones included. */
  readonly unchanged: number
  /** Objects read, and checked, to answer. */
  readonly read: { readonly objects: number; readonly bytes: number }
}

/** One change to one step. */
export interface Change {
  readonly version: Version
  readonly kind: "introduced" | "edited" | "cascaded" | "reissued" | "adjusted" | "moved" | "removed"
  /** The step's id in this version, or its last id when it was removed. */
  readonly id: string
  readonly key: string
  readonly changed: ReadonlyArray<string>
}

/** The recorded life of one step, newest change first. */
export interface Trace {
  readonly changes: ReadonlyArray<Change>
  readonly versions: number
  readonly read: Comparison["read"]
}

/** What recording a generation wrote. */
export interface Recorded {
  readonly version: Version
  readonly objects: number
  readonly bytes: number
}

export interface Service {
  /**
   * Encodes a plan outside any transaction and returns the write. The write
   * joins the caller's transaction, so a host commits it with `PlanStore`'s.
   * Recording a generation again returns the version it already has.
   */
  readonly prepare: (plan: Plan.Plan, createdAtMs: number) => Effect.Effect<
    Effect.Effect<Recorded, PlanHistoryError>,
    PlanHistoryError
  >
  readonly record: (plan: Plan.Plan, createdAtMs: number) => Effect.Effect<Recorded, PlanHistoryError>
  /** A flow's versions, newest first. */
  readonly versions: (
    flow: string,
    options?: { readonly limit?: number; readonly before?: number }
  ) => Effect.Effect<ReadonlyArray<Version>, PlanHistoryError>
  /** Finds what an approval pinned: a plan's generation (the newest by default) or a digest. */
  readonly find: (
    target: { readonly planId: string; readonly generation?: number } | { readonly digest: string }
  ) => Effect.Effect<Option.Option<Version>, PlanHistoryError>
  readonly compare: (
    from: string,
    to: string,
    options?: { readonly explain?: "edited" | "all" }
  ) => Effect.Effect<Comparison, PlanHistoryError>
  readonly trace: (
    flow: string,
    nodeId: string,
    options?: { readonly limit?: number }
  ) => Effect.Effect<Trace, PlanHistoryError>
  /** Rebuilds the whole plan and verifies it with the compiler. */
  readonly restore: (receipt: string) => Effect.Effect<Plan.Plan, PlanHistoryError>
}

export class PlanHistory extends Context.Service<PlanHistory, Service>()("PlanHistory") {}

const fail = (code: PlanHistoryError["code"], message: string, cause?: unknown) =>
  new PlanHistoryError({ code, message, cause })

const decoding = <A>(message: string, decode: () => A): Effect.Effect<A, PlanHistoryError> =>
  Effect.try({ try: decode, catch: (cause) => fail("decode_failed", message, cause) })

const persisting = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, PlanHistoryError, R> =>
  Effect.mapError(
    effect,
    (cause) => cause instanceof PlanHistoryError ? cause : fail("persistence_failed", "plan history storage failed", cause)
  )

/**
 * The run length new trees are written with.
 *
 * Shorter runs store less around an edit, and make every tree longer. Of 8, 32
 * and 128, 32 stored a one-step edit in the fewest bytes at both 1,000 and
 * 10,000 nodes. Tests shorten it so that small plans span many runs.
 */
export const RunLength = Context.Reference<Codec.RunLength>("PlanHistory/RunLength", {
  defaultValue: () => ({ mean: 32, maximum: 256 })
})

const receiptPrefix = "receipt1_"

interface VersionRow {
  readonly flow: string
  readonly seq: number | bigint | string
  readonly plan_id: string
  readonly generation: number | bigint | string
  readonly digest: string
  readonly receipt: Uint8Array
  readonly tree: Uint8Array
  readonly envelope: Uint8Array
  readonly created_at_ms: number | bigint | string
}

interface Opened {
  readonly version: Version
  readonly tree: Codec.Token
}

const batchSize = 500

const batches = <A>(items: ReadonlyArray<A>): ReadonlyArray<ReadonlyArray<A>> =>
  Array.from({ length: Math.ceil(items.length / batchSize) }, (_, index) =>
    items.slice(index * batchSize, (index + 1) * batchSize))

/** Objects one operation has already fetched and checked. */
interface Reader {
  /** Fetches what is missing, refusing an absent object or one whose bytes do not match its name. */
  readonly need: (tokens: Iterable<Codec.Token>) => Effect.Effect<void, PlanHistoryError>
  readonly tree: (token: Codec.Token) => ReadonlyArray<Pairing.PlacedRun>
  readonly leaves: (token: Codec.Token) => ReadonlyArray<Codec.Leaf>
  readonly keys: (token: Codec.Token) => ReadonlyArray<Codec.Binding>
  readonly declaration: (token: Codec.Token) => Codec.Reference<number>
  readonly used: () => Comparison["read"]
}

type Host = SqlClient.SqlClient | DurableWriter.DurableWriter | Digest.Digest

export const make: Effect.Effect<Service, never, Host> = Effect.gen(function*() {
  const sql = yield* SqlClient.SqlClient
  const writer = yield* DurableWriter.DurableWriter
  const digests = yield* Digest.Digest
  const runLength = yield* RunLength
  const hash = (bytes: Uint8Array) => Effect.map(digests.digest(Digest.sha256, bytes), Codec.tokenOf)

  const makeReader = (): Reader => {
    const objects = new Map<Codec.Token, Uint8Array>()
    const decoded = new Map<Codec.Token, unknown>()
    let bytes = 0
    const once = <A>(decode: (bytes: Uint8Array) => A) => (token: Codec.Token): A => {
      const known = decoded.get(token)
      if (known !== undefined) return known as A
      const value = decode(objects.get(token)!)
      decoded.set(token, value)
      return value
    }
    return {
      need: Effect.fnUntraced(function*(tokens) {
        const missing = [...new Set(tokens)].filter((token) => !objects.has(token))
        for (const batch of batches(missing)) {
          const rows = yield* sql<{ hash: Uint8Array; bytes: Uint8Array }>`
            SELECT hash, bytes FROM flows_plan_history_objects WHERE ${sql.in("hash", batch.map(Codec.bytesOf))}
          `.pipe(persisting)
          for (const row of rows) {
            const token = yield* hash(row.bytes)
            if (token !== Codec.tokenOf(row.hash)) {
              return yield* fail("decode_failed", "a plan history object does not match its hash")
            }
            objects.set(token, row.bytes)
            bytes += row.bytes.length
          }
          if (rows.length !== batch.length) {
            return yield* fail("decode_failed", "a plan history object is missing")
          }
        }
      }),
      tree: once((value) => Pairing.place(Codec.decodeTree(value))),
      leaves: once(Codec.decodeLeaves),
      keys: once(Codec.decodeKeys),
      declaration: once(Codec.decodeDeclaration),
      used: () => ({ objects: objects.size, bytes })
    }
  }

  const openRow = Effect.fnUntraced(function*(row: VersionRow) {
    const receipt = yield* hash(row.envelope)
    const envelope = yield* decoding("could not decode a plan history version", () => Codec.decodeEnvelope(row.envelope))
    const tree = Codec.tokenOf(row.tree)
    if (
      receipt !== Codec.tokenOf(row.receipt) || envelope.tree !== Codec.hexOf(tree) ||
      envelope.flow !== row.flow || envelope.planId !== row.plan_id ||
      envelope.generation !== Number(row.generation) || envelope.digest !== row.digest
    ) {
      return yield* fail("decode_failed", "a plan history version does not match its receipt")
    }
    const opened: Opened = {
      tree,
      version: {
        receipt: receiptPrefix + Codec.hexOf(receipt),
        flow: envelope.flow,
        seq: Number(row.seq),
        planId: envelope.planId,
        generation: envelope.generation,
        baseDigest: envelope.baseDigest,
        digest: envelope.digest,
        nodes: envelope.nodes,
        createdAtMs: Number(row.created_at_ms)
      }
    }
    return opened
  })

  const openReceipt = Effect.fnUntraced(function*(receipt: string) {
    const token = yield* Effect.try({
      try: () => {
        if (!receipt.startsWith(receiptPrefix)) throw new TypeError("Expected a plan history receipt")
        return Codec.tokenOfHex(receipt.slice(receiptPrefix.length))
      },
      catch: (cause) => fail("not_found", "not a plan history receipt", cause)
    })
    const rows = yield* sql<VersionRow>`
      SELECT * FROM flows_plan_history_versions WHERE receipt = ${Codec.bytesOf(token)}
    `.pipe(persisting)
    if (rows[0] === undefined) return yield* fail("not_found", `no plan is recorded under ${receipt}`)
    return yield* openRow(rows[0])
  })

  const treesOf = (reader: Reader, tokens: ReadonlyArray<Codec.Token>) =>
    Effect.andThen(
      reader.need(tokens),
      decoding("could not decode a plan history tree", () => tokens.map(reader.tree))
    )

  /** The nodes of some runs, once their leaves and keys are fetched. */
  const entriesOf = Effect.fnUntraced(function*(reader: Reader, runs: ReadonlyArray<Pairing.PlacedRun>) {
    yield* reader.need(runs.flatMap((run) => [run.leaves, run.keys]))
    return yield* decoding("could not decode a plan history run", () =>
      runs.flatMap((run) => {
        const leaves = reader.leaves(run.leaves)
        const keys = reader.keys(run.keys)
        if (leaves.length !== run.count || keys.length !== run.count) {
          throw new TypeError("Run length does not match its tree")
        }
        return leaves.map((leaf, index): Pairing.Entry => ({
          ...leaf,
          ...keys[index]!,
          ordinal: run.start + index
        }))
      }))
  })

  /** Declarations under ids, fetching the ids they refer to and nothing else. */
  const declarationsOf = Effect.fnUntraced(function*(
    reader: Reader,
    runs: ReadonlyArray<Pairing.PlacedRun>,
    entries: ReadonlyArray<Pairing.Entry>
  ) {
    yield* reader.need(entries.map((entry) => entry.declaration))
    const runAt = (ordinal: number): Pairing.PlacedRun => {
      let low = 0
      let high = runs.length - 1
      while (low < high) {
        const middle = (low + high + 1) >>> 1
        if (runs[middle]!.start <= ordinal) low = middle
        else high = middle - 1
      }
      const run = runs[low]
      if (run === undefined || ordinal < 0 || ordinal >= run.start + run.count) {
        throw new TypeError("Declaration refers outside its plan")
      }
      return run
    }
    const referred = yield* decoding("could not decode a plan declaration", () =>
      entries.flatMap((entry) =>
        Codec.references(reader.declaration(entry.declaration)).map((distance) =>
          runAt(entry.ordinal + distance).leaves
        )
      ))
    yield* reader.need(referred)
    return yield* decoding("could not resolve a plan declaration", () => {
      const idAt = (ordinal: number) => {
        const run = runAt(ordinal)
        return reader.leaves(run.leaves)[ordinal - run.start]!.id
      }
      return new Map(entries.map((entry) => [
        entry,
        Codec.resolveDeclaration(reader.declaration(entry.declaration), entry.identities, entry.ordinal, idAt)
      ]))
    })
  })

  /** Everything two trees disagree on, classified. */
  const difference = Effect.fnUntraced(function*(
    reader: Reader,
    before: ReadonlyArray<Pairing.PlacedRun>,
    after: ReadonlyArray<Pairing.PlacedRun>,
    select: (pair: Pairing.Pair) => boolean,
    explain: (pair: Pairing.Pair) => boolean
  ) {
    const differing = Pairing.unshared(before, after)
    const older = yield* entriesOf(reader, differing.before)
    const newer = yield* entriesOf(reader, differing.after)
    const pairing = Pairing.pair(older, newer)
    const inspected = pairing.pairs.filter((pair) =>
      select(pair) && (pair.before.declaration !== pair.after.declaration ||
        pair.before.identities.join() !== pair.after.identities.join() ||
        (pair.before.key !== pair.after.key && explain(pair)))
    )
    const left = yield* declarationsOf(reader, before, inspected.map((pair) => pair.before))
    const right = yield* declarationsOf(reader, after, inspected.map((pair) => pair.after))
    const renamed = new Map(pairing.pairs.map((pair) => [pair.before.id, pair.after.id]))
    const olderById = new Map(older.map((entry) => [entry.id, entry.key]))
    const newerById = new Map(newer.map((entry) => [entry.id, entry.key]))
    // A step outside every differing run kept its id and key, so it did not move.
    const rekeyed = (id: string) => newerById.has(id) && olderById.get(id) !== newerById.get(id)
    const steps = yield* decoding("could not compare plan declarations", () =>
      pairing.pairs.filter(select).map((pair) => {
        const [previous, next] = [left.get(pair.before), right.get(pair.after)]
        const moved = pair.before.key !== pair.after.key
        if (previous === undefined || next === undefined) {
          return { ...pair, kind: moved ? "cascaded" as const : "same" as const, changed: undefined }
        }
        // Under the newer plan's ids, so a renamed input is not an edit.
        const aligned = Codec.renameReferences(previous, (id) => renamed.get(id) ?? id)
        const declared = Attribution.changedFields(aligned, next, () => false)
        if (moved) {
          return {
            ...pair,
            kind: declared.length === 0
              ? "cascaded" as const
              : Attribution.reissued(aligned, next, declared)
              ? "reissued" as const
              : "edited" as const,
            changed: Attribution.changedFields(previous, next, rekeyed)
          }
        }
        const adjusted = [...declared, ...Attribution.scheduling(aligned, next)]
        return { ...pair, kind: adjusted.length > 0 ? "adjusted" as const : "same" as const, changed: adjusted }
      }))
    return { pairing, steps }
  })

  const compare: Service["compare"] = Effect.fn("PlanHistory.compare")(function*(fromReceipt, toReceipt, options) {
    const from = yield* openReceipt(fromReceipt)
    const to = yield* openReceipt(toReceipt)
    const reader = makeReader()
    // One tree means the same nodes in the same order, and nothing to read.
    const identical = from.tree === to.tree
    const [before, after] = identical ? [[], []] : yield* treesOf(reader, [from.tree, to.tree])
    const explainAll = options?.explain === "all"
    const { pairing, steps } = yield* difference(reader, before!, after!, () => true, () => explainAll)
    const rekeyed = (kind: "edited" | "cascaded" | "reissued") =>
      steps.filter((step) => step.kind === kind).map((step): Rekeyed => ({
        id: step.after.id,
        from: Codec.keyOf(step.before.key),
        to: Codec.keyOf(step.after.key),
        ...(step.changed === undefined || (kind === "cascaded" && !explainAll) ? {} : { changed: step.changed })
      }))
    const edited = rekeyed("edited")
    const cascaded = rekeyed("cascaded")
    const reissued = rekeyed("reissued")
    return {
      from: from.version,
      to: to.version,
      identical,
      added: pairing.added.map((entry) => entry.id),
      removed: pairing.removed.map((entry) => entry.id),
      edited,
      cascaded,
      reissued,
      adjusted: steps.flatMap((step) =>
        step.kind === "adjusted" ? [{ id: step.after.id, changed: step.changed }] : []
      ),
      moved: pairing.pairs.flatMap((pair) =>
        pair.before.id === pair.after.id ? [] : [{ id: pair.after.id, from: pair.before.id }]
      ),
      reordered: Pairing.reordered(before!, after!, pairing),
      unchanged: to.version.nodes - pairing.added.length - edited.length - cascaded.length - reissued.length,
      read: reader.used()
    }
  })

  const versionRows = (flow: string, limit: number, before: number) =>
    sql<VersionRow>`
      SELECT * FROM flows_plan_history_versions WHERE flow = ${flow} AND seq < ${before}
      ORDER BY seq DESC LIMIT ${limit}
    `.pipe(persisting)

  const versions: Service["versions"] = Effect.fn("PlanHistory.versions")((flow, options) =>
    versionRows(flow, options?.limit ?? 50, options?.before ?? Number.MAX_SAFE_INTEGER).pipe(
      Effect.flatMap(Effect.forEach(openRow)),
      Effect.map((opened) => opened.map(({ version }) => version))
    )
  )

  const find: Service["find"] = Effect.fn("PlanHistory.find")(function*(target) {
    const rows = yield* ("digest" in target
      ? sql<VersionRow>`SELECT * FROM flows_plan_history_versions WHERE digest = ${target.digest}
          ORDER BY created_at_ms, plan_id, generation LIMIT 1`
      : target.generation === undefined
      ? sql<VersionRow>`SELECT * FROM flows_plan_history_versions WHERE plan_id = ${target.planId}
          ORDER BY generation DESC LIMIT 1`
      : sql<VersionRow>`SELECT * FROM flows_plan_history_versions
          WHERE plan_id = ${target.planId} AND generation = ${target.generation}`).pipe(persisting)
    return rows[0] === undefined ? Option.none() : Option.some((yield* openRow(rows[0])).version)
  })

  const trace: Service["trace"] = Effect.fn("PlanHistory.trace")(function*(flow, nodeId, options) {
    const limit = options?.limit ?? 100
    const rows = yield* versionRows(flow, limit, Number.MAX_SAFE_INTEGER)
    const history = yield* Effect.forEach(rows, openRow)
    const reader = makeReader()
    const trees = yield* treesOf(reader, history.map(({ tree }) => tree))
    const changes: Array<Change> = []
    const note = (at: number, kind: Change["kind"], entry: Pairing.Entry, changed: ReadonlyArray<string> = []) =>
      changes.push({
        version: history[at]!.version,
        kind,
        id: entry.id,
        key: Codec.keyOf(entry.key),
        changed
      })
    const absent = new Set<Codec.Token>()
    /** Looks the id up in a version, skipping runs already known not to hold it. */
    const locate = Effect.fnUntraced(function*(at: number, id: string) {
      const candidates = trees[at]!.filter((run) => !absent.has(run.leaves))
      yield* reader.need(candidates.map((run) => run.leaves))
      const run = yield* decoding("could not decode a plan history run", () =>
        candidates.find((candidate) => {
          if (reader.leaves(candidate.leaves).some((leaf) => leaf.id === id)) return true
          absent.add(candidate.leaves)
          return false
        }))
      if (run === undefined) return undefined
      return (yield* entriesOf(reader, [run])).find((entry) => entry.id === id)
    })
    const runOf = (at: number, entry: Pairing.Entry) =>
      trees[at]!.find((run) => entry.ordinal >= run.start && entry.ordinal < run.start + run.count)!
    let current: Pairing.Entry | undefined
    for (let at = 0; at < history.length; at++) {
      if (current === undefined) {
        // Not in this version: look for the newest older one that had it.
        current = yield* locate(at, nodeId)
        if (current !== undefined && at > 0) note(at - 1, "removed", current)
      }
      if (current === undefined) continue
      const entry: Pairing.Entry = current
      const older = trees[at + 1]
      if (older === undefined) {
        if (history[at]!.version.seq === 0) note(at, "introduced", entry)
        break
      }
      const run = runOf(at, entry)
      const shared = older.find((candidate) => candidate.leaves === run.leaves && candidate.keys === run.keys)
      if (shared !== undefined) {
        current = { ...entry, ordinal: entry.ordinal - run.start + shared.start }
        continue
      }
      const { pairing, steps } = yield* difference(
        reader,
        older,
        trees[at]!,
        (pair) => pair.after.ordinal === entry.ordinal,
        () => true
      )
      const step = steps[0]
      if (step === undefined) {
        const found = pairing.added.find((candidate) => candidate.ordinal === entry.ordinal)
        if (found === undefined) return yield* fail("decode_failed", "a plan history run lost a step")
        note(at, "introduced", found)
        break
      }
      if (step.kind !== "same") note(at, step.kind, step.after, step.changed ?? [])
      else if (step.before.id !== step.after.id) note(at, "moved", step.after)
      current = step.before
    }
    return { changes, versions: history.length, read: reader.used() }
  })

  const restore: Service["restore"] = Effect.fn("PlanHistory.restore")(function*(receipt) {
    const { tree, version } = yield* openReceipt(receipt)
    const reader = makeReader()
    const runs = (yield* treesOf(reader, [tree]))[0]!
    const entries = yield* entriesOf(reader, runs)
    const declarations = yield* declarationsOf(reader, runs, entries)
    const plan = yield* Plan.verify({
      planId: version.planId,
      flow: version.flow,
      generation: version.generation,
      baseDigest: version.baseDigest,
      digest: version.digest,
      nodes: entries.map((entry) => {
        const declaration = declarations.get(entry)!
        return {
          ...declaration,
          effects: declaration.material.effects,
          id: entry.id,
          key: Codec.keyOf(entry.key),
          generation: entry.generation
        }
      })
    }).pipe(
      Effect.provideService(Digest.Digest, digests),
      Effect.mapError((cause) => fail("decode_failed", "a restored plan failed verification", cause))
    )
    if (plan.nodes.length !== version.nodes) {
      return yield* fail("decode_failed", "a restored plan has the wrong number of nodes")
    }
    return plan
  })

  const encode = Effect.fnUntraced(function*(plan: Plan.Plan) {
    const ordinals = new Map(plan.nodes.map((node, ordinal) => [node.id, ordinal]))
    const encoded = yield* Effect.try({
      try: () =>
        plan.nodes.map((node, ordinal) => ({
          ...Codec.encodeDeclaration(Codec.declarationOf(node), ordinal, ordinals),
          key: Codec.keyToken(node.key),
          node
        })),
      catch: (cause) => fail("invalid_plan", "a plan node has no history encoding", cause)
    })
    const named = yield* Effect.forEach(encoded, ({ bytes, identities, key, node }) =>
      Effect.map(hash(bytes), (declaration) => ({
        bytes,
        binding: { key, identities } satisfies Codec.Binding,
        leaf: { id: node.id, generation: node.generation, declaration } satisfies Codec.Leaf
      })))
    const runs: Array<{ readonly run: Codec.Run; readonly objects: ReadonlyMap<Codec.Token, Uint8Array> }> = []
    let start = 0
    for (let index = 0; index < named.length; index++) {
      if (index < named.length - 1 && !Codec.endsRun(named[index]!.leaf.declaration, index - start + 1, runLength)) continue
      const members = named.slice(start, index + 1)
      const leaves = Codec.encodeLeaves(members.map((member) => member.leaf))
      const keys = Codec.encodeKeys(members.map((member) => member.binding))
      const run = { count: members.length, leaves: yield* hash(leaves), keys: yield* hash(keys) }
      runs.push({
        run,
        objects: new Map([
          ...members.map((member) => [member.leaf.declaration, member.bytes] as const),
          [run.leaves, leaves],
          [run.keys, keys]
        ])
      })
      start = index + 1
    }
    const treeBytes = Codec.encodeTree(runs.map(({ run }) => run))
    const tree = yield* hash(treeBytes)
    const envelope = Codec.encodeEnvelope({
      version: "flows/plan-history/v1",
      planId: plan.planId,
      flow: plan.flow,
      generation: plan.generation,
      baseDigest: plan.baseDigest,
      digest: plan.digest,
      nodes: plan.nodes.length,
      tree: Codec.hexOf(tree)
    })
    return { envelope, receipt: yield* hash(envelope), runs, tree, treeBytes }
  })

  const present = Effect.fnUntraced(function*(tokens: ReadonlyArray<Codec.Token>) {
    const found = new Set<Codec.Token>()
    for (const batch of batches(tokens)) {
      const rows = yield* sql<{ hash: Uint8Array }>`
        SELECT hash FROM flows_plan_history_objects WHERE ${sql.in("hash", batch.map(Codec.bytesOf))}
      `
      for (const row of rows) found.add(Codec.tokenOf(row.hash))
    }
    return found
  })

  const prepare: Service["prepare"] = Effect.fn("PlanHistory.prepare")(function*(candidate, createdAtMs) {
    const plan = yield* Plan.verify(candidate).pipe(
      Effect.provideService(Digest.Digest, digests),
      Effect.mapError((cause) => fail("invalid_plan", "the plan failed verification", cause))
    )
    const { envelope, receipt, runs, tree, treeBytes } = yield* encode(plan)
    const versionAt = sql<VersionRow>`
      SELECT * FROM flows_plan_history_versions
      WHERE plan_id = ${plan.planId} AND generation = ${plan.generation}
    `
    return writer.write(Effect.gen(function*() {
      const existing = (yield* versionAt)[0]
      if (existing !== undefined) {
        if (Codec.tokenOf(existing.receipt) !== receipt) {
          return yield* fail("conflict", `plan ${plan.planId} generation ${plan.generation} holds another plan`)
        }
        return { version: (yield* openRow(existing)).version, objects: 0, bytes: 0 }
      }
      // A run commits with every declaration it names, so a run that is
      // already stored needs none of its declarations looked up.
      const held = yield* present([...new Set(runs.flatMap(({ run }) => [run.leaves, run.keys]))])
      const objects = new Map([
        ...runs.flatMap(({ objects: own, run }) =>
          [...own].filter(([token]) => !held.has(token) && (token === run.keys || !held.has(run.leaves)))
        ),
        [tree, treeBytes] as const
      ])
      const known = yield* present([...objects.keys()])
      const written = [...objects].filter(([token]) => !known.has(token))
      for (const batch of batches(written)) {
        yield* sql`INSERT INTO flows_plan_history_objects ${
          sql.insert(batch.map(([token, bytes]) => ({ hash: Codec.bytesOf(token), bytes })) as [
            { hash: Uint8Array; bytes: Uint8Array }
          ])
        }`
      }
      const next = yield* sql<{ seq: number | string | null }>`
        SELECT MAX(seq) AS seq FROM flows_plan_history_versions WHERE flow = ${plan.flow}
      `
      yield* sql`INSERT INTO flows_plan_history_versions ${
        sql.insert({
          flow: plan.flow,
          seq: next[0]!.seq === null ? 0 : Number(next[0]!.seq) + 1,
          plan_id: plan.planId,
          generation: plan.generation,
          digest: plan.digest,
          receipt: Codec.bytesOf(receipt),
          tree: Codec.bytesOf(tree),
          envelope,
          created_at_ms: createdAtMs
        })
      }`
      return {
        version: (yield* openRow((yield* versionAt)[0]!)).version,
        objects: written.length,
        bytes: written.reduce((total, [, bytes]) => total + bytes.length, 0)
      }
    })).pipe(persisting)
  })

  return {
    prepare,
    record: (plan, createdAtMs) => Effect.flatten(prepare(plan, createdAtMs)),
    versions,
    find,
    compare,
    trace,
    restore
  }
})

/** Provides the history over the host's database, writer and digest. */
export const layer = Layer.effect(PlanHistory, make)

/**
 * A `PlanStore` that also keeps history, for a host that already has one.
 *
 * Every caller of `PlanStore`, `PlanScheduler` included, keeps its code. The
 * plan and its history commit in one transaction or not at all. A plan the
 * store refuses is left to the store, so its errors do not change.
 */
export const layerRecording: Layer.Layer<
  PlanStore.PlanStore,
  never,
  PlanStore.PlanStore | PlanHistory | DurableWriter.DurableWriter
> = Layer.effect(
  PlanStore.PlanStore,
  Effect.gen(function*() {
    const store = yield* PlanStore.PlanStore
    const history = yield* PlanHistory
    const writer = yield* DurableWriter.DurableWriter
    const recording = <A>(
      candidate: Plan.Plan,
      createdAtMs: number,
      write: Effect.Effect<A, PlanStore.PlanStoreError>,
      keeps: (outcome: A) => boolean
    ) =>
      history.prepare(candidate, createdAtMs).pipe(
        Effect.flatMap((commit) =>
          writer.write(Effect.tap(write, (outcome) => keeps(outcome) ? Effect.asVoid(commit) : Effect.void))
        ),
        // The store refuses such a plan too, and its error is the one callers
        // know. Were it ever to accept one, the plan rolls back with its history.
        Effect.catchIf(
          (cause) => cause instanceof PlanHistoryError && cause.code === "invalid_plan",
          (cause) => writer.write(Effect.andThen(write, Effect.fail(cause)))
        ),
        Effect.mapError((cause) =>
          cause instanceof PlanStore.PlanStoreError ? cause : new PlanStore.PlanStoreError({
            code: "persistence_failed",
            message: "plan persistence failed",
            cause
          })
        )
      )
    return {
      get: store.get,
      record: (plan, createdAtMs) =>
        recording(plan, createdAtMs, store.record(plan, createdAtMs), (outcome) => outcome._tag !== "Conflict"),
      append: (plan) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          recording(plan, Math.floor(now), store.append(plan), () => true))
    }
  })
)
