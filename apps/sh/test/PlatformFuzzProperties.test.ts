import { DatabaseSync, type SQLInputValue } from "node:sqlite"
import { Effect } from "effect"
import { afterEach, describe, expect, it, vi } from "vitest"
import { buildSlackPayload, buildTelegramText, drainAlerts } from "../src/canary/alerts.ts"
import { evaluateTransitions, SqliteCanaryStore } from "../src/canary/state.ts"
import type {
  AlertPolicyConfig,
  AlertSinkConfig,
  CanaryAlertBatch,
  CanaryFetch,
  CanaryReport,
  ProbeAlertState,
  ProbeResult,
  ProbeStateTransition,
} from "../src/canary/types.ts"
import {
  loadLocalPreferences,
  pendingChangesetRequest,
  saveLocalPreferences,
  settleChangesetRequest,
} from "../src/client/LocalStore.ts"
import type { CiResult } from "../src/protocol/CiRun.ts"
import { blocksCloudPurchase } from "../src/protocol/CloudAccess.ts"
import type { Changeset, CommitInfo, Sandbox, User } from "../src/protocol/Schemas.ts"
import { adjacent, layout } from "../src/ui/CiLayout.ts"
import {
  BoxStorageIdentity,
  executionDescriptor,
  executionFromProps,
  executionProps,
} from "../worker/BoxStorageScope.ts"
import { reconcileChangesetMerge } from "../worker/ChangesetReconciliation.ts"
import { emptyLease } from "../worker/DriverLease.ts"
import { HubCore, makeMemoryHubStore } from "../worker/HubCore.ts"
import { makeDurableObjectHubStore } from "../worker/HubObject.ts"
import { treeBytes } from "../worker/PublicSource.ts"
import { repositoryAdmission } from "../worker/RepositoryAdmission.ts"
import { httpCategory, requestMethod, requestRoute } from "../worker/RequestTelemetry.ts"
import { validComputeAbsentReceipt, validStopOutcome, validStopReceipt } from "../worker/SandboxStop.ts"
import { verifiedSfsGeneration } from "../worker/SfsStopCheckpoint.ts"
import { makeDoSqlExecutor } from "../worker/citc/DoSqlMetadata.ts"
import { computeGitTreeOid, gitObjectHash, hashGitBlob } from "../worker/citc/GitFormat.ts"
import {
  applyManifestDelta,
  canonicalizeTreeEntries,
  decodeSfs1Manifest,
  encodeSfs1Manifest,
  type ManifestDeltaEntry,
  type TreeEntry,
} from "../worker/citc/Manifest.ts"
import { threeWayMergeTrees } from "../worker/citc/Merge.ts"
import type { Sql } from "../worker/cloud/Cache.ts"
import { ciViews } from "../worker/cloud/CiView.ts"
import { ceiling, spendable } from "../worker/cloud/Cost.ts"
import { teamClassifier, type TeamClassifierRow } from "../worker/cloud/TeamClassifier.ts"

const BASE_SEED = (Number(process.env["SH_FUZZ_SEED"] ?? 0x517cc1b7) >>> 0) || 0x517cc1b7

interface Rng {
  readonly seed: number
  next: () => number
  int: (min: number, max: number) => number
  bool: (p?: number) => boolean
  pick: <T>(items: ReadonlyArray<T>) => T
  hex: (len: number) => string
  string: (alphabet: string, minLen: number, maxLen: number) => string
}

function makeRng(caseIndex: number): Rng {
  const seed = (BASE_SEED + Math.imul(caseIndex + 1, 0x9e3779b9)) >>> 0
  let state = seed
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (min: number, max: number): number => min + Math.floor(next() * (max - min + 1))
  const bool = (p = 0.5): boolean => next() < p
  const pick = <T>(items: ReadonlyArray<T>): T => items[int(0, items.length - 1)]!
  const hex = (len: number): string => {
    const chars = "0123456789abcdef"
    let out = ""
    for (let i = 0; i < len; i++) out += chars[int(0, 15)]!
    return out
  }
  const string = (alphabet: string, minLen: number, maxLen: number): string => {
    const len = int(minLen, maxLen)
    let out = ""
    for (let i = 0; i < len; i++) out += alphabet[int(0, alphabet.length - 1)]!
    return out
  }
  return { seed, next, int, bool, pick, hex, string }
}

const ZERO_SHA = "0".repeat(64)
const SEGMENTS = ["a", "b", "c", "src", "pkg", "lib", "x-1", "x.2", "x0", "caf\u00e9", "d"] as const

function randomValidTree(rng: Rng, maxLeaves = 14, maxDepth = 4): ReadonlyArray<TreeEntry> {
  const dirs = new Set<string>()
  const leaves = new Map<string, TreeEntry>()
  const leafCount = rng.int(0, maxLeaves)
  for (let i = 0; i < leafCount; i++) {
    const depth = rng.int(1, maxDepth)
    const parts: Array<string> = []
    for (let d = 0; d < depth; d++) parts.push(rng.pick(SEGMENTS))
    const path = parts.join("/")
    if (dirs.has(path)) continue
    let ancestorConflict = false
    for (let d = 1; d < parts.length; d++) {
      const anc = parts.slice(0, d).join("/")
      if (leaves.has(anc)) {
        ancestorConflict = true
        break
      }
    }
    if (ancestorConflict) continue
    for (let d = 1; d < parts.length; d++) dirs.add(parts.slice(0, d).join("/"))
    const kind = rng.pick(["file", "file", "symlink", "dir"] as const)
    if (kind === "dir") {
      dirs.add(path)
      leaves.set(path, { path, kind: "dir", mode: 0o040755, size: 0, sha256: ZERO_SHA })
    } else if (kind === "file") {
      leaves.set(path, {
        path,
        kind: "file",
        mode: rng.bool(0.25) ? 0o100755 : 0o100644,
        size: rng.int(0, 10_000),
        sha256: rng.hex(64),
      })
    } else {
      const target = rng.string("abcxyz0123/-_.", 1, 20)
      leaves.set(path, {
        path,
        kind: "symlink",
        mode: 0o120777,
        size: new TextEncoder().encode(target).byteLength,
        sha256: ZERO_SHA,
        target,
      })
    }
  }
  return canonicalizeTreeEntries(Array.from(leaves.values()))
}

function makeTransactionalSql() {
  const db = new DatabaseSync(":memory:")
  const sql: Sql = {
    exec(query: string, ...args: unknown[]) {
      if (args.length === 0 && query.includes(";")) {
        db.exec(query)
        return { toArray: () => [] }
      }
      const rows = db.prepare(query).all(...(args as Array<SQLInputValue>))
      return { toArray: () => rows }
    },
  }
  const transactionSync = <A>(body: () => A): A => {
    db.exec("BEGIN IMMEDIATE")
    try {
      const result = body()
      db.exec("COMMIT")
      return result
    } catch (error) {
      db.exec("ROLLBACK")
      throw error
    }
  }
  return { db, sql, transactionSync }
}

function makeMemorySql(): Sql {
  return makeTransactionalSql().sql
}

class MemoryStorage implements Storage {
  readonly #map = new Map<string, string>()
  get length(): number {
    return this.#map.size
  }
  clear(): void {
    this.#map.clear()
  }
  getItem(key: string): string | null {
    return this.#map.get(key) ?? null
  }
  key(index: number): string | null {
    return Array.from(this.#map.keys())[index] ?? null
  }
  removeItem(key: string): void {
    this.#map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.#map.set(key, value)
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("Platform Fuzz & Property-Based Suite (Replayable Seeds)", () => {
  // 1
  it("property: computeGitTreeOid matches recursive PublicSource treeBytes hashing across slash-boundary trees and satisfies algebraic mode, order, and content invariants", () => {
    const rng = makeRng(1)
    const encoder = new TextEncoder()
    const boundarySegments = [
      "a",
      "a-",
      "a-1",
      "a.",
      "a.1",
      "a0",
      "a_1",
      "b",
      "b-x",
      "b.x",
      "b0",
      "caf\u00e9",
      "caf\u00e9-1",
      "z",
    ] as const

    // Independent recursive Git tree serializer built solely on PublicSource.treeBytes + gitObjectHash.
    interface OracleDir {
      readonly dirs: Map<string, OracleDir>
      readonly leaves: Map<string, { readonly mode: string; readonly sha: string }>
    }
    const newOracleDir = (): OracleDir => ({ dirs: new Map(), leaves: new Map() })
    const hashOracleDir = (dir: OracleDir): string => {
      const items: Array<{ readonly path: string; readonly mode: string; readonly type: string; readonly sha: string }> = []
      for (const [name, sub] of dir.dirs) {
        items.push({ path: name, mode: "040000", type: "tree", sha: hashOracleDir(sub) })
      }
      for (const [name, leaf] of dir.leaves) {
        items.push({ path: name, mode: leaf.mode, type: "blob", sha: leaf.sha })
      }
      return gitObjectHash("tree", treeBytes(items))
    }
    const oracleTreeOid = (entries: ReadonlyArray<TreeEntry>, blobOids: ReadonlyMap<string, string>): string => {
      const root = newOracleDir()
      for (const entry of entries) {
        if (entry.kind === "dir") continue
        const parts = entry.path.split("/")
        let cur = root
        for (let i = 0; i < parts.length - 1; i++) {
          const seg = parts[i]
          if (seg === undefined) throw new Error("Unexpected empty path segment")
          let next = cur.dirs.get(seg)
          if (!next) {
            next = newOracleDir()
            cur.dirs.set(seg, next)
          }
          cur = next
        }
        const leafName = parts[parts.length - 1]
        if (leafName === undefined) throw new Error("Unexpected missing leaf segment")
        const mode = entry.kind === "symlink" ? "120000" : (entry.mode & 0o111) !== 0 ? "100755" : "100644"
        const sha =
          entry.kind === "symlink"
            ? hashGitBlob(encoder.encode(entry.target ?? ""))
            : blobOids.get(entry.path) ?? hashGitBlob(new Uint8Array(0))
        cur.leaves.set(leafName, { mode, sha })
      }
      return hashOracleDir(root)
    }

    let slashBoundaryCollisions = 0

    for (let trial = 0; trial < 200; trial++) {
      const dirs = new Set<string>()
      const leaves = new Map<string, TreeEntry>()
      const blobOids = new Map<string, string>()

      // On every 4th trial, deliberately seed a directory alongside files flanking ASCII '/' (0x2f):
      // '-' (0x2d) < '.' (0x2e) < '/' (0x2f) < '0' (0x30) < '_' (0x5f).
      if (trial % 4 === 0) {
        const stem = rng.pick(["a", "b", "caf\u00e9"] as const)
        dirs.add(stem)
        const seededFiles = [`${stem}-1`, `${stem}.1`, `${stem}/child.txt`, `${stem}0`, `${stem}_1`]
        for (const p of seededFiles) {
          const mode = rng.pick([0o100644, 0o100600, 0o100755, 0o100711] as const)
          const oid = rng.hex(40)
          leaves.set(p, { path: p, kind: "file", mode, size: rng.int(0, 4096), sha256: rng.hex(64) })
          blobOids.set(p, oid)
        }
        slashBoundaryCollisions += 1
      }

      const extraCount = rng.int(0, 14)
      for (let i = 0; i < extraCount; i++) {
        const depth = rng.int(1, 4)
        const parts: Array<string> = []
        for (let d = 0; d < depth; d++) parts.push(rng.pick(boundarySegments))
        const path = parts.join("/")
        if (dirs.has(path) || leaves.has(path)) continue
        let ancestorConflict = false
        for (let d = 1; d < parts.length; d++) {
          if (leaves.has(parts.slice(0, d).join("/"))) {
            ancestorConflict = true
            break
          }
        }
        if (ancestorConflict) continue
        for (let d = 1; d < parts.length; d++) dirs.add(parts.slice(0, d).join("/"))
        const kind = rng.pick(["file", "file", "symlink", "dir"] as const)
        if (kind === "dir") {
          dirs.add(path)
          leaves.set(path, { path, kind: "dir", mode: 0o040755, size: 0, sha256: ZERO_SHA })
        } else if (kind === "file") {
          const mode = rng.pick([0o100644, 0o100600, 0o100640, 0o100755, 0o100711, 0o100700] as const)
          leaves.set(path, { path, kind: "file", mode, size: rng.int(0, 10_000), sha256: rng.hex(64) })
          if (rng.bool(0.9)) blobOids.set(path, rng.hex(40))
        } else {
          const target = rng.string("abcxyz0123/-_.", 1, 24)
          leaves.set(path, {
            path,
            kind: "symlink",
            mode: 0o120777,
            size: encoder.encode(target).byteLength,
            sha256: ZERO_SHA,
            target,
          })
        }
      }

      const entries = canonicalizeTreeEntries(Array.from(leaves.values()))
      const actualOid = computeGitTreeOid(entries, blobOids)
      const expectedOid = oracleTreeOid(entries, blobOids)
      expect(actualOid, `seed=${rng.seed} trial=${trial} differential`).toBe(expectedOid)
      expect(actualOid, `seed=${rng.seed} trial=${trial} sha1`).toMatch(/^[0-9a-f]{40}$/)

      const nonDirEntries = entries.filter((e) => e.kind !== "dir")
      if (nonDirEntries.length === 0) {
        expect(actualOid, `seed=${rng.seed} trial=${trial} empty`).toBe("4b825dc642cb6eb9a060e54bf8d69288fbee4904")
      }

      // Input permutation invariance (Fisher-Yates shuffle).
      const shuffled = [...entries]
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rng.int(0, i)
        const tmp = shuffled[i]
        const swap = shuffled[j]
        if (tmp !== undefined && swap !== undefined) {
          shuffled[i] = swap
          shuffled[j] = tmp
        }
      }
      expect(computeGitTreeOid(shuffled, blobOids), `seed=${rng.seed} trial=${trial} permutation`).toBe(actualOid)

      // Explicit empty directory invariance: stripping dir entries or adding an empty dir leaves OID unchanged.
      const withExtraDir: ReadonlyArray<TreeEntry> = [
        ...nonDirEntries,
        { path: "__empty_dir_probe__/nested", kind: "dir", mode: 0o040755, size: 0, sha256: ZERO_SHA },
      ]
      expect(computeGitTreeOid(nonDirEntries, blobOids), `seed=${rng.seed} trial=${trial} strip-dirs`).toBe(actualOid)
      expect(computeGitTreeOid(withExtraDir, blobOids), `seed=${rng.seed} trial=${trial} add-dir`).toBe(actualOid)

      // POSIX execute-bit equivalence classes: non-exec bits are ignored, flipping exec bit changes OID.
      const sameClass = entries.map((e): TreeEntry =>
        e.kind !== "file" ? e : { ...e, mode: (e.mode & 0o111) !== 0 ? 0o100700 : 0o100600 },
      )
      expect(computeGitTreeOid(sameClass, blobOids), `seed=${rng.seed} trial=${trial} mode-class`).toBe(actualOid)

      const firstFileIdx = entries.findIndex((e) => e.kind === "file")
      if (firstFileIdx >= 0) {
        const targetFile = entries[firstFileIdx]
        if (targetFile !== undefined) {
          const flippedMode = entries.map((e, idx): TreeEntry =>
            idx === firstFileIdx ? { ...e, mode: (e.mode & 0o111) !== 0 ? 0o100644 : 0o100755 } : e,
          )
          expect(computeGitTreeOid(flippedMode, blobOids), `seed=${rng.seed} trial=${trial} flip-exec`).not.toBe(
            actualOid,
          )

          const mutatedBlobs = new Map(blobOids)
          const oldOid = blobOids.get(targetFile.path) ?? hashGitBlob(new Uint8Array(0))
          const newOid = (oldOid.startsWith("0") ? "1" : "0") + oldOid.slice(1)
          mutatedBlobs.set(targetFile.path, newOid)
          expect(computeGitTreeOid(entries, mutatedBlobs), `seed=${rng.seed} trial=${trial} mutate-blob`).not.toBe(
            actualOid,
          )
        }
      }

      // Symlink target sensitivity: altering any symlink target must alter the tree OID.
      const firstLinkIdx = entries.findIndex((e) => e.kind === "symlink")
      if (firstLinkIdx >= 0) {
        const mutatedLink = entries.map((e, idx): TreeEntry =>
          idx === firstLinkIdx ? { ...e, target: `${e.target ?? ""}_alt` } : e,
        )
        expect(computeGitTreeOid(mutatedLink, blobOids), `seed=${rng.seed} trial=${trial} mutate-symlink`).not.toBe(
          actualOid,
        )
      }
    }

    // Verify slash-boundary ordering explicitly in PublicSource.treeBytes: '-' < '.' < '/' (dir) < '0' < '_'.
    const dummySha = "e69de29bb2d1d6434b8b29ae775ad8c2e48c5391"
    const orderedRaw = treeBytes([
      { path: "foo_1", mode: "100644", type: "blob", sha: dummySha },
      { path: "foo0", mode: "100644", type: "blob", sha: dummySha },
      { path: "foo", mode: "040000", type: "tree", sha: dummySha },
      { path: "foo.1", mode: "100644", type: "blob", sha: dummySha },
      { path: "foo-1", mode: "100644", type: "blob", sha: dummySha },
    ])
    const decodedHeaders: Array<string> = []
    let pos = 0
    while (pos < orderedRaw.byteLength) {
      const nul = orderedRaw.indexOf(0, pos)
      expect(nul).toBeGreaterThan(pos)
      decodedHeaders.push(new TextDecoder().decode(orderedRaw.subarray(pos, nul)))
      pos = nul + 1 + 20
    }
    expect(decodedHeaders).toEqual([
      "100644 foo-1",
      "100644 foo.1",
      "40000 foo",
      "100644 foo0",
      "100644 foo_1",
    ])
    expect(slashBoundaryCollisions).toBe(50)
  })

  // 2
  it("property: CiView incremental x-progress-offset state machine matches an independent cursor-and-cooldown oracle", async () => {
    const rng = makeRng(2)
    for (let trial = 0; trial < 45; trial++) {
      const sql = makeMemorySql()
      sql.exec(`CREATE TABLE sh_ci_runs (
        run TEXT PRIMARY KEY, box TEXT NOT NULL, funding TEXT NOT NULL, cost INTEGER NOT NULL,
        deadline INTEGER NOT NULL, expires INTEGER NOT NULL, generation INTEGER NOT NULL, receipt TEXT)`)
      let now = 50_000
      const views = ciViews(sql, () => now)
      const runId = `fuzz-run-${trial}`
      sql.exec("INSERT INTO sh_ci_runs VALUES (?,?,?,?,?,?,?,NULL)", runId, "cloud-1", "f1", 10, 500_000, 600_000, 1)
      views.start(runId)

      const chunks = Array.from({ length: 12 }, (_, i) =>
        `${JSON.stringify({ label: `//p:t${i}`, status: i % 3 === 0 ? "hit" : "ran", durationMs: i * 10 })}\n`,
      )
      const lengths = chunks.map((c) => Buffer.byteLength(c))
      const offsets: Array<number> = [0]
      for (const l of lengths) offsets.push(offsets.at(-1)! + l)

      let committedIdx = 0
      let committedBytes = 0
      let lastUpdated = 0

      for (let step = 0; step < 30; step++) {
        now += rng.pick([0, 100, 499, 500, 800])
        const action = rng.int(0, 4)
        let reqOffset: number
        let body: string

        if (action <= 1 && committedIdx < chunks.length) {
          // Contiguous next chunk
          reqOffset = committedBytes
          body = chunks[committedIdx]!
        } else if (action === 2 && committedIdx > 0) {
          // Replay an already-committed chunk
          const idx = rng.int(0, committedIdx - 1)
          reqOffset = offsets[idx]!
          body = chunks[idx]!
        } else if (action === 3 && committedIdx + 1 < chunks.length) {
          // Forward gap
          reqOffset = offsets[committedIdx + 1]!
          body = chunks[committedIdx + 1]!
        } else if (committedIdx > 0 && committedIdx < chunks.length) {
          // Partial overlap spanning old + new
          reqOffset = offsets[committedIdx - 1]!
          body = chunks[committedIdx - 1]! + chunks[committedIdx]!
        } else {
          continue
        }

        const len = Buffer.byteLength(body)
        const expectedStatus =
          reqOffset < committedBytes && reqOffset + len <= committedBytes
            ? 204
            : reqOffset !== committedBytes
              ? 409
              : now - lastUpdated < 500
                ? 429
                : 204

        const res = await views.upload(
          "cloud-1",
          runId,
          new Request("https://hub/ci-progress", {
            method: "POST",
            headers: {
              "content-length": String(len),
              "x-progress-offset": String(reqOffset),
            },
            body,
          }),
        )

        if (expectedStatus === 204 && reqOffset === committedBytes) {
          committedBytes += len
          committedIdx += 1
          lastUpdated = now
        }

        expect(res.status, `seed=${rng.seed} trial=${trial} step=${step}`).toBe(expectedStatus)
        expect(res.headers.get("x-progress-next-offset"), `seed=${rng.seed} trial=${trial} step=${step}`).toBe(
          String(committedBytes),
        )
      }

      const view = (await views.read("cloud-1", null).json()) as { results: Array<CiResult> }
      expect(view.results.length, `seed=${rng.seed} trial=${trial}`).toBe(committedIdx)
    }
  })

  // 3
  it("property: applyManifestDelta commutes on disjoint multi-kind subtrees, is idempotent, and directory tombstones annihilate all descendants", () => {
    const rng = makeRng(3)
    for (let trial = 0; trial < 150; trial++) {
      const base = randomValidTree(rng, 10, 3)
      const leftFile = `left/sub/${rng.string("abcd", 1, 5)}.ts`
      const rightFile = `right/nested/${rng.string("efgh", 1, 5)}.ts`
      const deltaA: Array<ManifestDeltaEntry> = [
        { path: leftFile, op: "put", sha256: rng.hex(64), size: rng.int(0, 500), mode: rng.bool(0.5) ? 0o100755 : 0o100644 },
        { path: `left/link-${rng.string("abcd", 1, 3)}`, op: "symlink", target: "../x" },
        { path: "left/empty/inner", op: "mkdir" },
      ]
      const deltaB: Array<ManifestDeltaEntry> = [
        { path: rightFile, op: "put", sha256: rng.hex(64), size: rng.int(0, 500), mode: 0o100644 },
        { path: "right/empty-dir", op: "mkdir" },
      ]

      // Disjoint subtree commutativity (byte-identical SFS1 manifests).
      const abTree = applyManifestDelta(applyManifestDelta(base, deltaA), deltaB)
      const baTree = applyManifestDelta(applyManifestDelta(base, deltaB), deltaA)
      const abBytes = encodeSfs1Manifest(abTree)
      const baBytes = encodeSfs1Manifest(baTree)
      expect(abBytes, `seed=${rng.seed} trial=${trial}`).toEqual(baBytes)

      // Idempotence: reapplying deltaA produces the exact same canonical tree.
      expect(applyManifestDelta(abTree, deltaA), `seed=${rng.seed} trial=${trial}`).toEqual(abTree)

      // Replacing a directory with a file removes all descendants under that directory.
      const replaced = applyManifestDelta(abTree, [
        { path: "right", op: "put", sha256: rng.hex(64), size: 7, mode: 0o100644 },
      ])
      expect(
        replaced.filter((e) => e.path === "right" || e.path.startsWith("right/")).map((e) => `${e.kind}:${e.path}`),
        `seed=${rng.seed} trial=${trial}`,
      ).toEqual(["file:right"])

      // Directory tombstone annihilates the entire subtree.
      const wiped = applyManifestDelta(decodeSfs1Manifest(abBytes), [{ path: "left", op: "tombstone" }])
      expect(
        wiped.some((e) => e.path === "left" || e.path.startsWith("left/")),
        `seed=${rng.seed} trial=${trial}`,
      ).toBe(false)
    }
  })

  // 4
  it("property: CiLayout enforces topological rank order, non-overlapping 2D boxes, canvas bounds, and acyclic directional arrow focus", () => {
    const rng = makeRng(4)
    const keys = ["ArrowRight", "ArrowLeft", "ArrowDown", "ArrowUp"] as const
    for (let trial = 0; trial < 120; trial++) {
      const n = rng.int(2, 24)
      const results: Array<CiResult> = []
      for (let i = 0; i < n; i++) {
        const needs: Array<string> = []
        for (let j = 0; j < i; j++) {
          if (rng.bool(0.22)) needs.push(`t${j}`)
        }
        // Occasionally duplicate a need or reference a missing external label.
        if (needs.length > 0 && rng.bool(0.3)) needs.push(needs[0]!)
        if (rng.bool(0.2)) needs.push("external-missing")
        results.push({
          label: `t${i}`,
          status: rng.pick(["waiting", "running", "ran", "hit", "failed", "skipped"] as const),
          ...(needs.length > 0 ? { needs } : {}),
        })
      }
      // Shuffle input order to ensure ranking is independent of arrival order.
      const shuffled = [...results].sort(() => rng.next() - 0.5)

      for (const vertical of [false, true]) {
        const g = layout(shuffled, vertical)
        const w = vertical ? 124 : 220
        const h = vertical ? 82 : 88
        expect(g.nodes.length, `seed=${rng.seed} trial=${trial}`).toBe(n)

        const byLabel = new Map(g.nodes.map((node) => [node.r.label, node]))
        for (const node of g.nodes) {
          expect(node.x, `seed=${rng.seed} trial=${trial}`).toBeGreaterThanOrEqual(0)
          expect(node.y, `seed=${rng.seed} trial=${trial}`).toBeGreaterThanOrEqual(0)
          expect(node.x + w, `seed=${rng.seed} trial=${trial}`).toBeLessThanOrEqual(g.xMax)
          expect(node.y + h, `seed=${rng.seed} trial=${trial}`).toBeLessThanOrEqual(g.yMax)
        }
        // Pairwise non-overlap
        for (let i = 0; i < g.nodes.length; i++) {
          const a = g.nodes[i]!
          for (let j = i + 1; j < g.nodes.length; j++) {
            const b = g.nodes[j]!
            const disjoint = a.x + w <= b.x || b.x + w <= a.x || a.y + h <= b.y || b.y + h <= a.y
            expect(disjoint, `seed=${rng.seed} trial=${trial} overlap ${a.r.label}/${b.r.label}`).toBe(true)
          }
        }
        // Every rendered edge strictly increases depth.
        for (const edge of g.edges) {
          const from = byLabel.get(edge.from.label)!
          const to = byLabel.get(edge.to.label)!
          expect(from.depth, `seed=${rng.seed} trial=${trial}`).toBeLessThan(to.depth)
        }
        // Repeated arrow moves in one fixed direction can never cycle.
        const dirKey = rng.pick(keys)
        let curIdx = rng.int(0, g.nodes.length - 1)
        const visited = new Set<number>([curIdx])
        for (let hop = 0; hop <= g.nodes.length; hop++) {
          const nextNode = adjacent(g.nodes, curIdx, dirKey)
          if (!nextNode) break
          const nextIdx = g.nodes.indexOf(nextNode)
          expect(visited.has(nextIdx), `seed=${rng.seed} trial=${trial} arrow cycle`).toBe(false)
          visited.add(nextIdx)
          curIdx = nextIdx
        }
      }
    }
  })

  // 5
  it("property: threeWayMergeTrees enforces deep ancestor closure and file-dir-conflict detection against an independent reference oracle", () => {
    const rng = makeRng(5)
    const sig = (e: TreeEntry | undefined): string =>
      e ? `${e.kind}|${e.mode}|${e.size}|${e.sha256}|${e.target ?? ""}` : "<none>"
    let fileDirCasesHit = 0

    for (let trial = 0; trial < 260; trial++) {
      let base = randomValidTree(rng, 8, 4)
      let ours = randomValidTree(rng, 8, 4)
      let theirs = randomValidTree(rng, 8, 4)

      // Actively synthesize base-dir -> file/symlink vs descendant additions to stress ancestor closure.
      if (trial % 3 === 0) {
        const slot = rng.pick(["slot", "slot/mid", "a/b"] as const)
        const child = `${slot}/sub/leaf.txt`
        const baseDir: TreeEntry = { path: slot, kind: "dir", mode: 0o040755, size: 0, sha256: ZERO_SHA }
        const asNonDir: TreeEntry = rng.bool(0.5)
          ? { path: slot, kind: "file", mode: 0o100644, size: 5, sha256: rng.hex(64) }
          : { path: slot, kind: "symlink", mode: 0o120777, size: 3, sha256: ZERO_SHA, target: "dst" }
        const childFile: TreeEntry = { path: child, kind: "file", mode: 0o100644, size: 9, sha256: rng.hex(64) }
        base = canonicalizeTreeEntries([baseDir])
        ours = canonicalizeTreeEntries(rng.bool(0.5) ? [asNonDir] : [baseDir, childFile])
        theirs = canonicalizeTreeEntries(ours.some((e) => e.path === child) ? [asNonDir] : [baseDir, childFile])
      }

      const bMap = new Map(base.map((e) => [e.path, e]))
      const oMap = new Map(ours.map((e) => [e.path, e]))
      const tMap = new Map(theirs.map((e) => [e.path, e]))
      const paths = new Set([...bMap.keys(), ...oMap.keys(), ...tMap.keys()])

      const oracleMerged = new Map<string, TreeEntry>()
      const oracleConflictReasons = new Set<string>()
      for (const p of paths) {
        const b = bMap.get(p)
        const o = oMap.get(p)
        const t = tMap.get(p)
        if (sig(o) === sig(t)) {
          if (o) oracleMerged.set(p, o)
        } else if (sig(b) === sig(o)) {
          if (t) oracleMerged.set(p, t)
        } else if (sig(b) === sig(t)) {
          if (o) oracleMerged.set(p, o)
        } else if (!b) {
          oracleConflictReasons.add(`${p}:add-add`)
        } else if (!o || !t) {
          oracleConflictReasons.add(`${p}:modify-delete`)
        } else if (o.kind !== t.kind) {
          oracleConflictReasons.add(`${p}:type-conflict`)
        } else {
          oracleConflictReasons.add(`${p}:modify-modify`)
        }
      }
      for (const p of oracleMerged.keys()) {
        const parts = p.split("/")
        for (let i = 1; i < parts.length; i++) {
          const anc = parts.slice(0, i).join("/")
          const ancEntry = oracleMerged.get(anc)
          if (ancEntry && ancEntry.kind !== "dir") {
            oracleConflictReasons.add(`${anc}:file-dir-conflict`)
          }
        }
      }

      const actual = threeWayMergeTrees(base, ours, theirs)
      if (actual.conflicts.some((c) => c.reason === "file-dir-conflict")) fileDirCasesHit += 1
      expect(actual.ok, `seed=${rng.seed} trial=${trial}`).toBe(oracleConflictReasons.size === 0)
      if (actual.ok) {
        expect(actual.merged, `seed=${rng.seed} trial=${trial}`).toEqual(
          canonicalizeTreeEntries(Array.from(oracleMerged.values())),
        )
      } else {
        const actualSet = new Set(actual.conflicts.map((c) => `${c.path}:${c.reason}`))
        expect(actualSet, `seed=${rng.seed} trial=${trial}`).toEqual(oracleConflictReasons)
      }
    }
    expect(fileDirCasesHit).toBeGreaterThan(50)
  })

  // 6
  it("property: makeDurableObjectHubStore SQLite visibility, quota counts, compute accrual, and runnable-gated CAS match an independent oracle", async () => {
    const rng = makeRng(6)
    const owners = ["gh:alice", "gh:bob", "gh:will"] as const
    const statuses: ReadonlyArray<Sandbox["status"]> = [
      "starting",
      "ready",
      "sleeping",
      "stopping",
      "stopped",
      "recovery-required",
    ]
    const repos = [
      { org: "acme", repo: "approved", defaultBranch: "main" },
      { org: "acme", repo: "unlisted", defaultBranch: "main" },
    ] as const
    const dayKeyOf = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    const utcDayStart = (ms: number) => Math.floor(ms / 86_400_000) * 86_400_000

    for (let trial = 0; trial < 25; trial++) {
      const { sql, transactionSync } = makeTransactionalSql()
      const store = makeDurableObjectHubStore(sql, transactionSync)
      const {
        accrueUserCompute,
        accrueSandboxCompute,
        listVisibleSandboxes,
        countActiveSandboxesForUser,
        countGlobalActiveSandboxes,
      } = store
      if (
        !accrueUserCompute ||
        !accrueSandboxCompute ||
        !listVisibleSandboxes ||
        !countActiveSandboxesForUser ||
        !countGlobalActiveSandboxes
      ) {
        throw new Error("Expected DurableObjectHubStore to expose SQLite visibility, quota, and compute accrual methods")
      }
      const oracleBoxes = new Map<string, { sb: Sandbox; accruedAt: number }>()
      const oracleMinutes = new Map<string, number>()
      const oracleChangesets = new Map<string, Changeset>()
      const addMinutes = (ownerId: string, dayKey: string, mins: number) => {
        if (mins <= 0) return
        const k = `${ownerId}|${dayKey}`
        oracleMinutes.set(k, (oracleMinutes.get(k) ?? 0) + mins)
      }
      const accrueEntry = (entry: { sb: Sandbox; accruedAt: number }, nowMs: number, stopped: boolean) => {
        if (entry.sb.isMain || entry.sb.id.startsWith("cloud-")) return
        if (!stopped && !["starting", "ready", "stopping"].includes(entry.sb.status)) return
        const dayKey = dayKeyOf(nowMs)
        const start = Math.max(entry.accruedAt, utcDayStart(nowMs))
        const elapsed = Math.max(0, nowMs - start)
        const mins = stopped ? (elapsed >= 1000 ? Math.ceil(elapsed / 60_000) : 0) : Math.floor(elapsed / 60_000)
        if (stopped) {
          addMinutes(entry.sb.ownerId, dayKey, mins)
          entry.accruedAt = nowMs
        } else if (mins >= 1) {
          addMinutes(entry.sb.ownerId, dayKey, mins)
          entry.accruedAt = start + mins * 60_000
        }
      }

      let now = Date.UTC(2026, 11, 18, 23, 55, 0)
      let boxSeq = 0
      let csSeq = 0

      for (let step = 0; step < 35; step++) {
        now += rng.pick([500, 15_000, 65_000, 180_000])
        const op = rng.int(0, 4)

        if (op === 0) {
          // Insert or update a sandbox across empty, repo, main, and cloud-prefixed variants.
          const reuse = oracleBoxes.size > 0 && rng.bool(0.35)
          const existing = reuse ? oracleBoxes.get(rng.pick([...oracleBoxes.keys()]))! : undefined
          const isCloud = existing ? existing.sb.id.startsWith("cloud-") : rng.bool(0.2)
          const kind: Sandbox["kind"] = existing ? existing.sb.kind : rng.bool(0.6) ? "repo" : "empty"
          const isMain = existing ? existing.sb.isMain : kind === "repo" && !isCloud && rng.bool(0.2)
          const id = existing ? existing.sb.id : `${isCloud ? "cloud-" : "sb-"}${++boxSeq}`
          const ownerId = existing ? existing.sb.ownerId : rng.pick(owners)
          const repo = existing ? existing.sb.repo : kind === "repo" ? rng.pick(repos) : null
          const sb: Sandbox = {
            id,
            kind,
            repo,
            branch: isMain ? "main" : `br-${boxSeq}`,
            isMain,
            parentSandboxId: null,
            ownerId,
            ownerLogin: ownerId.slice(3),
            status: rng.pick(statuses),
            headCommit: null,
            commits: [],
            lease: emptyLease(),
            createdAt: existing ? existing.sb.createdAt : now,
            updatedAt: now,
          }
          await Effect.runPromise(store.saveSandbox(sb))
          if (existing) existing.sb = sb
          else oracleBoxes.set(id, { sb, accruedAt: now })
        } else if (op === 1) {
          const ownerId = rng.pick(owners)
          const actual = await Effect.runPromise(accrueUserCompute(ownerId, now))
          for (const entry of oracleBoxes.values()) {
            if (entry.sb.ownerId === ownerId) accrueEntry(entry, now, false)
          }
          const expectedMins = oracleMinutes.get(`${ownerId}|${dayKeyOf(now)}`) ?? 0
          expect(actual.computeMinutesToday, `seed=${rng.seed} trial=${trial} step=${step}`).toBe(expectedMins)
        } else if (op === 2 && oracleBoxes.size > 0) {
          const id = rng.pick([...oracleBoxes.keys()])
          const stopped = rng.bool(0.5)
          await Effect.runPromise(accrueSandboxCompute(id, now, stopped))
          const entry = oracleBoxes.get(id)!
          accrueEntry(entry, now, stopped)
          const usage = await Effect.runPromise(store.getUsage(entry.sb.ownerId, dayKeyOf(now)))
          expect(usage.computeMinutesToday, `seed=${rng.seed} trial=${trial} step=${step}`).toBe(
            oracleMinutes.get(`${entry.sb.ownerId}|${dayKeyOf(now)}`) ?? 0,
          )
        } else if (op === 3 && oracleBoxes.size > 0) {
          const targetId = rng.pick([...oracleBoxes.keys()])
          const target = oracleBoxes.get(targetId)!.sb
          const isRunnable = !["stopping", "stopped", "recovery-required"].includes(target.status)
          const createNew = oracleChangesets.size === 0 || rng.bool(0.5)
          const csId = createNew ? `cs-${++csSeq}` : rng.pick([...oracleChangesets.keys()])
          const prev = oracleChangesets.get(csId) ?? null
          const expectedArg = rng.bool(0.75) ? prev : prev ? { ...prev, title: "stale-title" } : null
          const nextCs: Changeset = prev
            ? { ...prev, title: `t-${step}` }
            : {
                id: csId,
                repo: repos[0],
                sandboxId: targetId,
                branch: target.branch,
                baseBranch: "main",
                parentChangesetId: null,
                title: `t-${step}`,
                status: "open",
                commits: [],
                authorId: target.ownerId,
                authorLogin: target.ownerLogin,
                stackIndex: csSeq,
                createdAt: now,
                mergedAt: null,
              }
          const actual = await Effect.runPromise(
            store.compareAndSwapChangeset(csId, expectedArg, nextCs, targetId),
          )
          const matchPrev =
            expectedArg === null ? prev === null : prev !== null && JSON.stringify(prev) === JSON.stringify(expectedArg)
          const expectedOk = isRunnable && matchPrev
          if (expectedOk) oracleChangesets.set(csId, nextCs)
          expect(actual, `seed=${rng.seed} trial=${trial} step=${step} cas`).toBe(expectedOk)
        } else {
          // Verify SQL visibility & quota predicates against oracle.
          const viewer = rng.pick(owners)
          const isMaintainer = viewer === "gh:will"
          const kindFilter = rng.pick([undefined, "empty", "repo"] as const)
          const repoFilter = kindFilter === "empty" ? undefined : rng.pick([undefined, "acme/approved"] as const)
          const visible = await Effect.runPromise(
            listVisibleSandboxes({
              userId: viewer,
              isMaintainer,
              ...(kindFilter !== undefined ? { kind: kindFilter } : {}),
              ...(repoFilter !== undefined ? { repoSlug: repoFilter } : {}),
            }),
          )
          const expectedIds = [...oracleBoxes.values()]
            .map((e) => e.sb)
            .filter((sb) => {
              if (sb.status === "stopped") return false
              if (sb.id.startsWith("cloud-") && sb.ownerId !== viewer) return false
              if (kindFilter !== undefined && sb.kind !== kindFilter) return false
              const slug = sb.repo ? `${sb.repo.org}/${sb.repo.repo}`.toLowerCase() : ""
              if (repoFilter !== undefined) {
                if (slug !== repoFilter) return false
              } else if (!isMaintainer && sb.kind === "empty" && sb.ownerId !== viewer) {
                return false
              }
              return true
            })
            .map((sb) => sb.id)
            .sort()
          expect(visible.map((s) => s.id).sort(), `seed=${rng.seed} trial=${trial} step=${step} visible`).toEqual(
            expectedIds,
          )

          const isApproved = (o: string, r: string) => `${o}/${r}` === "acme/approved"
          const activeForUser = await Effect.runPromise(countActiveSandboxesForUser(viewer, isApproved))
          const expectedActive = [...oracleBoxes.values()].filter(({ sb }) => {
            if (sb.ownerId !== viewer || sb.isMain || sb.status === "stopped" || sb.status === "recovery-required") {
              return false
            }
            return sb.repo === null || isApproved(sb.repo.org, sb.repo.repo)
          }).length
          expect(activeForUser, `seed=${rng.seed} trial=${trial} step=${step} userActive`).toBe(expectedActive)

          const globalActive = await Effect.runPromise(countGlobalActiveSandboxes())
          const expectedGlobal = [...oracleBoxes.values()].filter(
            ({ sb }) => !sb.isMain && !["stopped", "stopping", "recovery-required"].includes(sb.status),
          ).length
          expect(globalActive, `seed=${rng.seed} trial=${trial} step=${step} globalActive`).toBe(expectedGlobal)
        }
      }
    }
  })

  // 7
  it("property: Cloud Cost ceiling is strictly linear with 180s buffer and spendable always holds back at least 20%", () => {
    const rng = makeRng(7)
    const ratePerSecond = ceiling(1, 0) - ceiling(0, 0)
    expect(ratePerSecond).toBeGreaterThan(0)

    for (let trial = 0; trial < 300; trial++) {
      const s1 = rng.int(0, 7_200)
      const ds = rng.int(1, 1_800)
      const o1 = rng.int(0, 100_000)
      const doVal = rng.int(1, 50_000)

      expect(ceiling(s1, o1), `seed=${rng.seed} trial=${trial}`).toBe((s1 + 180) * ratePerSecond + o1)
      expect(ceiling(s1 + ds, o1) - ceiling(s1, o1), `seed=${rng.seed} trial=${trial}`).toBe(ds * ratePerSecond)
      expect(ceiling(s1, o1 + doVal) - ceiling(s1, o1), `seed=${rng.seed} trial=${trial}`).toBe(doVal)

      const net = rng.int(0, 1_000_000_000)
      const sp = spendable(net)
      expect(sp, `seed=${rng.seed} trial=${trial}`).toBeGreaterThanOrEqual(0)
      expect(sp % 4, `seed=${rng.seed} trial=${trial}`).toBe(0)
      // At least 20% holdback: 5 * sp <= 4 * net, and sp is the largest multiple of 4 satisfying it.
      expect(sp * 5, `seed=${rng.seed} trial=${trial}`).toBeLessThanOrEqual(net * 4)
      expect((sp + 4) * 5, `seed=${rng.seed} trial=${trial}`).toBeGreaterThan(net * 4)
      expect(spendable(net + rng.int(0, 500)), `seed=${rng.seed} trial=${trial}`).toBeGreaterThanOrEqual(sp)
    }
  })

  // 8
  it("property: reconcileChangesetMerge preserves commits idempotently and rejects every single-field receipt or head mismatch", () => {
    const rng = makeRng(8)
    for (let trial = 0; trial < 180; trial++) {
      const baseOid = rng.hex(40)
      const headOid = rng.hex(40)
      const landedOid = rng.hex(40)
      const currentMainOid = rng.bool(0.5) ? landedOid : rng.hex(40)
      const treeOid = rng.hex(40)
      const manifestSha = rng.hex(64)
      const csId = `cs-${rng.hex(6)}`
      const snapId = `snap-${rng.hex(6)}`
      const sbId = `sb-${rng.hex(6)}`
      const repoId = `org${rng.int(0, 9)}/repo${rng.int(0, 9)}`
      const [org, repo] = repoId.split("/") as [string, string]
      const branch = rng.pick(["main", "trunk"] as const)

      const main: Sandbox = {
        id: `main-${org}-${repo}`,
        kind: "repo",
        repo: { org, repo, defaultBranch: "main" },
        branch: "main",
        isMain: true,
        parentSandboxId: null,
        ownerId: "gh:1",
        ownerLogin: "will",
        status: "ready",
        headCommit: null,
        commits: [{ sha: baseOid, message: "base", author: "will", branch: "main", timestamp: 1 }],
        lease: emptyLease(),
        createdAt: 1,
        updatedAt: 1,
        storageHeadCommitId: baseOid,
      }
      const cs: Changeset = {
        id: csId,
        repo: { org, repo, defaultBranch: "main" },
        sandboxId: sbId,
        branch: "fork",
        baseBranch: "main",
        parentChangesetId: null,
        title: "t",
        status: "open",
        commits: [],
        authorId: "gh:2",
        authorLogin: "alice",
        stackIndex: 0,
        createdAt: 2,
        mergedAt: null,
        storageSnapshot: {
          snapshotId: snapId,
          repoId,
          sandboxId: sbId,
          sourceRef: "refs/heads/fork",
          baseCommitId: baseOid,
          headCommitId: headOid,
        },
      }
      const receipt = {
        operationId: `land-${csId}-${snapId}`,
        repoId,
        snapshotId: snapId,
        sandboxId: sbId,
        baseCommitId: baseOid,
        headCommitId: headOid,
        previousMainCommitId: baseOid,
        landedCommitId: landedOid,
        gitTreeOid: treeOid,
        manifestSha256: manifestSha,
      }
      const landedCommit: CommitInfo = { sha: landedOid, message: "l", author: "alice", branch, timestamp: 10 }
      const currentMainCommit: CommitInfo = { sha: currentMainOid, message: "c", author: "will", branch, timestamp: 20 }
      const input = {
        changesetId: csId,
        receipt,
        expectedMainHead: baseOid,
        landedCommit,
        currentMainCommit,
        mainSandboxId: main.id,
        now: 100,
      }

      const out = reconcileChangesetMerge(cs, main, input)
      expect(out.changeset.status, `seed=${rng.seed} trial=${trial}`).toBe("merged")
      expect(out.mainSandbox.storageHeadCommitId).toBe(currentMainOid)
      const shas = out.mainSandbox.commits.map((c) => c.sha)
      expect(new Set(shas).size, `seed=${rng.seed} trial=${trial}`).toBe(shas.length)
      expect(shas).toContain(landedOid)
      expect(shas).toContain(currentMainOid)

      // Replay with same operationId is idempotent and keeps original mergedAt.
      const replay = reconcileChangesetMerge(out.changeset, main, { ...input, now: 999 })
      expect(replay.changeset.mergedAt).toBe(100)

      // Single-field tamper must throw.
      const fault = trial % 7
      const brokenInput =
        fault === 0 ? { ...input, expectedMainHead: rng.hex(40) + "x" }
        : fault === 1 ? { ...input, receipt: { ...receipt, snapshotId: "wrong" } }
        : fault === 2 ? { ...input, receipt: { ...receipt, repoId: "other/repo" } }
        : fault === 3 ? { ...input, receipt: { ...receipt, sandboxId: "sb-other" } }
        : fault === 4 ? { ...input, receipt: { ...receipt, operationId: "land-wrong" } }
        : fault === 5 ? { ...input, receipt: { ...receipt, gitTreeOid: "not-40-hex" } }
        : { ...input, landedCommit: { ...landedCommit, sha: "0".repeat(39) + (landedOid.endsWith("0") ? "1" : "0") } }
      expect(() => reconcileChangesetMerge(cs, main, brokenInput), `seed=${rng.seed} trial=${trial} fault=${fault}`).toThrow()
    }
  })

  // 9
  it("property: canary evaluateTransitions matches an independent anti-flap state-machine oracle across multi-tick traces", () => {
    const rng = makeRng(9)
    for (let trace = 0; trace < 80; trace++) {
      const policy: AlertPolicyConfig = {
        failThreshold: rng.int(1, 4),
        recoverThreshold: rng.int(1, 3),
        repeatAlertAfterMs: rng.bool(0.5) ? 0 : rng.int(1_000, 3_000),
        maxHistoryRuns: 100,
      }
      let prodStates: ReadonlyMap<string, ProbeAlertState> = new Map()
      const oracle = new Map<
        string,
        { status: "healthy" | "suspect" | "failing"; cf: number; cs: number; alerted: "healthy" | "failing"; alertAt: number }
      >()
      let nowMs = 10_000
      const probeIds = ["p-a", "p-b", "p-c"] as const

      for (let tick = 0; tick < 20; tick++) {
        nowMs += rng.int(500, 2_000)
        const probes: Array<ProbeResult> = probeIds.map((id) => {
          const ok = rng.bool(0.5)
          return {
            id,
            name: id,
            group: "homepage",
            url: `https://smithers.sh/${id}`,
            critical: true,
            ok,
            status: ok ? 200 : 503,
            durationMs: 50,
            slaMs: 5_000,
            slaBreached: false,
            timedOut: false,
            ...(ok ? {} : { error: "down" }),
          }
        })
        const passed = probes.filter((p) => p.ok).length
        const report: CanaryReport = {
          schemaVersion: 1,
          runId: `r-${trace}-${tick}`,
          startedAt: new Date(nowMs).toISOString(),
          finishedAt: new Date(nowMs + 10).toISOString(),
          timestampMs: nowMs,
          durationMs: 10,
          vantage: "fuzz",
          overall: passed === probes.length ? "green" : "red",
          counts: {
            total: probes.length,
            passed,
            failed: probes.length - passed,
            criticalFailed: probes.length - passed,
            slaBreached: 0,
            timedOut: 0,
          },
          probes,
        }

        const expectedKinds: Array<string> = []
        for (const p of probes) {
          const cur = oracle.get(p.id) ?? { status: "healthy", cf: 0, cs: 0, alerted: "healthy", alertAt: 0 }
          if (!p.ok) {
            const cf = cur.cf + 1
            const reached = cf >= policy.failThreshold
            const status = reached ? "failing" : "suspect"
            let alerted = cur.alerted
            let alertAt = cur.alertAt
            if (reached) {
              if (cur.alerted !== "failing") {
                alerted = "failing"
                alertAt = nowMs
                expectedKinds.push(`${p.id}:green_to_red`)
              } else if (policy.repeatAlertAfterMs > 0 && nowMs - cur.alertAt >= policy.repeatAlertAfterMs) {
                alertAt = nowMs
                expectedKinds.push(`${p.id}:repeat_red`)
              }
            }
            oracle.set(p.id, { status, cf, cs: 0, alerted, alertAt })
          } else {
            const cs = cur.cs + 1
            let status: "healthy" | "suspect" | "failing" = "healthy"
            let alerted = cur.alerted
            let alertAt = cur.alertAt
            if (cur.alerted === "failing") {
              if (cs >= policy.recoverThreshold) {
                status = "healthy"
                alerted = "healthy"
                alertAt = nowMs
                expectedKinds.push(`${p.id}:red_to_green`)
              } else {
                status = "failing"
              }
            }
            oracle.set(p.id, { status, cf: 0, cs, alerted, alertAt })
          }
        }

        const res = evaluateTransitions(prodStates, report, policy)
        prodStates = res.nextStates
        expect(
          res.transitions.map((t) => `${t.probeId}:${t.kind}`),
          `seed=${rng.seed} trace=${trace} tick=${tick}`,
        ).toEqual(expectedKinds)
        if (expectedKinds.length === 0) {
          expect(res.alertBatch).toBeNull()
        } else {
          const hasRed = expectedKinds.some((k) => k.endsWith("red"))
          const hasGreen = expectedKinds.some((k) => k.endsWith("green"))
          expect(res.alertBatch?.kind).toBe(hasRed && hasGreen ? "mixed" : hasRed ? "degraded" : "recovery")
        }
      }
    }
  })

  // 10
  it("property: canary outbox delivers alerts in order per channel without cross-channel starvation or duplicate acceptance", async () => {
    const rng = makeRng(10)
    for (let trial = 0; trial < 30; trial++) {
      const store = new SqliteCanaryStore(makeMemorySql(), { failThreshold: 1, recoverThreshold: 1 })
      const deliveredByChannel: Record<string, Array<string>> = { webhook: [], slack: [], email: [] }
      const down = { webhook: false, slack: false, email: false }

      const sinkConfig: AlertSinkConfig = {
        webhookUrl: "https://hooks.example/wh",
        slackWebhookUrl: "https://hooks.example/slack",
        email: async (batch) => {
          if (down.email) return false
          deliveredByChannel["email"]!.push(batch.alertId)
          return true
        },
      }
      const mockFetch: CanaryFetch = async (url, init) => {
        const channel = url.endsWith("/wh") ? "webhook" : "slack"
        if (down[channel]) return { status: 503, headers: { get: () => null }, text: async () => "", json: async () => ({}) }
        const parsedBody = JSON.parse(init?.body ?? "{}") as { readonly text?: string }
        const id = init?.headers?.["idempotency-key"] ?? parsedBody.text?.slice(0, 20) ?? "slack"
        deliveredByChannel[channel]!.push(id)
        return { status: 200, headers: { get: () => null }, text: async () => "ok", json: async () => ({}) }
      }

      const expectedAlertIds: Array<string> = []
      let at = 1_000
      let isOk = true
      for (let step = 0; step < 6; step++) {
        at += 1_000
        isOk = !isOk
        down.webhook = rng.bool(0.45)
        down.slack = rng.bool(0.45)
        down.email = rng.bool(0.45)
        const report: CanaryReport = {
          schemaVersion: 1,
          runId: `run-${trial}-${step}`,
          startedAt: new Date(at).toISOString(),
          finishedAt: new Date(at + 5).toISOString(),
          timestampMs: at,
          durationMs: 5,
          vantage: "fuzz",
          overall: isOk ? "green" : "red",
          counts: { total: 1, passed: isOk ? 1 : 0, failed: isOk ? 0 : 1, criticalFailed: isOk ? 0 : 1, slaBreached: 0, timedOut: 0 },
          probes: [
            {
              id: "p1",
              name: "P1",
              group: "homepage",
              url: "https://smithers.sh/",
              critical: true,
              ok: isOk,
              status: isOk ? 200 : 500,
              durationMs: 5,
              slaMs: 1_000,
              slaBreached: false,
              timedOut: false,
            },
          ],
        }
        const rec = store.recordRun(report)
        if (rec.alertBatch) expectedAlertIds.push(rec.alertBatch.alertId)
        await drainAlerts(store, at, sinkConfig, mockFetch)
      }

      down.webhook = false
      down.slack = false
      down.email = false
      await drainAlerts(store, at + 1_000, sinkConfig, mockFetch)

      expect(store.pendingCount(), `seed=${rng.seed} trial=${trial}`).toBe(0)
      expect(deliveredByChannel["webhook"], `seed=${rng.seed} trial=${trial}`).toEqual(expectedAlertIds)
      expect(deliveredByChannel["email"], `seed=${rng.seed} trial=${trial}`).toEqual(expectedAlertIds)
      expect(deliveredByChannel["slack"]?.length, `seed=${rng.seed} trial=${trial}`).toBe(expectedAlertIds.length)
    }
  })

  // 11
  it("property: teamClassifier respects storage/hint caps, run-ID idempotence, and printable-label invariants under fuzzing", () => {
    const rng = makeRng(11)
    const sql = makeMemorySql()
    const clf = teamClassifier(sql)
    const scope = "team-a/repo-1"

    for (let step = 0; step < 90; step++) {
      const rowCount = rng.int(1, 50)
      const rows: Array<TeamClassifierRow> = []
      for (let i = 0; i < rowCount; i++) {
        const label = `//pkg-${rng.int(0, 320)}:t-${rng.int(0, 9)}`
        const status = rng.pick(["ran", "ran", "ran", "failed", "hit", "skipped"] as const)
        rows.push({ label, status, durationMs: rng.int(0, 120_000) })
      }
      const runId = `run-${step}`
      clf.observe(scope, runId, rows)
      const afterFirst = sql.exec("SELECT model FROM cloud_ci_classifier WHERE scope=?", scope).toArray()[0]?.["model"]
      clf.observe(scope, runId, rows)
      const afterReplay = sql.exec("SELECT model FROM cloud_ci_classifier WHERE scope=?", scope).toArray()[0]?.["model"]
      expect(afterReplay, `seed=${rng.seed} step=${step}`).toBe(afterFirst)

      if (typeof afterFirst === "string") {
        const parsed = JSON.parse(afterFirst) as { runs: Array<string>; t: Array<unknown> }
        expect(parsed.t.length, `seed=${rng.seed} step=${step}`).toBeLessThanOrEqual(256)
        expect(parsed.runs.length, `seed=${rng.seed} step=${step}`).toBeLessThanOrEqual(128)
      }

      const hints = clf.priorities(scope)
      expect(hints.length, `seed=${rng.seed} step=${step}`).toBeLessThanOrEqual(100)
      const totalChars = hints.reduce((acc, h) => acc + h.length + 1, 0)
      expect(totalChars, `seed=${rng.seed} step=${step}`).toBeLessThanOrEqual(12_000)
      for (const h of hints) {
        expect(h, `seed=${rng.seed} step=${step}`).toMatch(/^[\x21-\x7e]{1,160}$/)
      }
    }
  })

  // 12
  it("property: DoSqlMetadata atomic CAS, createIfAbsent, and wildcard-safe prefix list match an in-memory KV oracle", async () => {
    const rng = makeRng(12)
    const namespaces = ["ref", "sb", "meta"] as const
    const keys = ["a/1", "a/2", "a%1", "a_1", "a'1", "b/1", "b/2", "c"] as const
    const prefixes = ["", "a", "a/", "a%", "a_", "a'", "b/"] as const

    const exec = makeDoSqlExecutor(makeMemorySql())
    const oracle = new Map<string, Map<string, string>>()
    const getOr = (ns: string, k: string) => oracle.get(ns)?.get(k)
    const setOr = (ns: string, k: string, v: string) => {
      let m = oracle.get(ns)
      if (!m) {
        m = new Map()
        oracle.set(ns, m)
      }
      m.set(k, v)
    }

    for (let step = 0; step < 220; step++) {
      const ns = rng.pick(namespaces)
      const k = rng.pick(keys)
      const val = JSON.stringify({ step, n: rng.int(0, 999) })
      const op = rng.int(0, 5)

      if (op === 0) {
        await exec.put(ns, k, val)
        setOr(ns, k, val)
      } else if (op === 1) {
        const expected = getOr(ns, k) === undefined
        const actual = await exec.createIfAbsent(ns, k, val)
        if (expected) setOr(ns, k, val)
        expect(actual, `seed=${rng.seed} step=${step}`).toBe(expected)
      } else if (op === 2) {
        const expVal = rng.bool(0.6) ? getOr(ns, k) : rng.bool(0.5) ? undefined : '"stale"'
        const expected = getOr(ns, k) === expVal
        const actual = await exec.compareAndSwap(ns, k, expVal, val)
        if (expected) setOr(ns, k, val)
        expect(actual, `seed=${rng.seed} step=${step}`).toBe(expected)
      } else if (op === 3) {
        await exec.del(ns, k)
        oracle.get(ns)?.delete(k)
      } else if (op === 4) {
        const k2 = rng.pick(keys)
        const ns2 = rng.pick(namespaces)
        const c1 = rng.bool(0.75) ? getOr(ns, k) : '"wrong"'
        const c2 = rng.bool(0.75) ? getOr(ns2, k2) : undefined
        const writes =
          ns === ns2 && k === k2
            ? [{ namespace: ns, key: k, valueJson: val }]
            : [
                { namespace: ns, key: k, valueJson: val },
                { namespace: ns2, key: k2, valueJson: JSON.stringify({ step, second: true }) },
              ]
        const expected = getOr(ns, k) === c1 && getOr(ns2, k2) === c2
        const actual = await exec.atomic({
          checks: [
            { namespace: ns, key: k, expectedJson: c1 },
            { namespace: ns2, key: k2, expectedJson: c2 },
          ],
          writes,
        })
        if (expected) {
          for (const w of writes) setOr(w.namespace, w.key, w.valueJson)
        }
        expect(actual, `seed=${rng.seed} step=${step}`).toBe(expected)
      } else {
        const prefix = rng.pick(prefixes)
        const actual = await exec.list(ns, prefix)
        const expected = Array.from(oracle.get(ns)?.entries() ?? [])
          .filter(([key]) => key.startsWith(prefix))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([, v]) => v)
        expect(actual, `seed=${rng.seed} step=${step} prefix=${prefix}`).toEqual(expected)
      }

      expect(await exec.get(ns, k), `seed=${rng.seed} step=${step}`).toBe(getOr(ns, k))
    }
  })

  // 13
  it("property: HubCore open/fork/stop lifecycle maintains exact active quota accounting and metered limits", async () => {
    const rng = makeRng(13)
    const admission = repositoryAdmission("acme/demo", new Set(["will"]))
    const users: ReadonlyArray<User> = [
      { id: "gh:u1", login: "u1", avatarUrl: "", role: "user" },
      { id: "gh:u2", login: "u2", avatarUrl: "", role: "user" },
      { id: "gh:will", login: "will", avatarUrl: "", role: "maintainer" },
    ]

    for (let trial = 0; trial < 25; trial++) {
      let clock = 1_000_000
      const store = makeMemoryHubStore()
      const hub = new HubCore({ store, admission, now: () => clock })
      const main = await Effect.runPromise(hub.openSandbox(users[2]!, { kind: "repo", org: "acme", repo: "demo" }))
      const known = new Map<string, { ownerId: string; status: "ready" | "stopping" | "stopped" | "recovery-required"; opId?: string }>()

      for (let step = 0; step < 30; step++) {
        clock += 5_000
        const actor = rng.pick(users)
        const op = rng.int(0, 3)

        if (op === 0) {
          const res = await Effect.runPromise(Effect.result(hub.openSandbox(actor, { kind: "empty" })))
          if (res._tag === "Success") {
            known.set(res.success.id, { ownerId: res.success.ownerId, status: "ready" })
          }
        } else if (op === 1) {
          const res = await Effect.runPromise(Effect.result(hub.forkSandbox(actor, { sourceSandboxId: main.id })))
          if (res._tag === "Success") {
            known.set(res.success.id, { ownerId: res.success.ownerId, status: "ready" })
          }
        } else if (op === 2) {
          const owned = [...known.entries()].filter(([, v]) => v.ownerId === actor.id && v.status === "ready")
          if (owned.length > 0) {
            const [id, rec] = rng.pick(owned)
            const pending = await Effect.runPromise(hub.requestStopSandbox(actor, id))
            rec.status = "stopping"
            rec.opId = pending.stopOperationId!
          }
        } else {
          const stopping = [...known.entries()].filter(([, v]) => v.ownerId === actor.id && v.status === "stopping")
          if (stopping.length > 0) {
            const [id, rec] = rng.pick(stopping)
            const absent = rng.bool(0.4)
            const done = await Effect.runPromise(
              hub.finalizeStopSandbox(
                actor,
                id,
                absent
                  ? {
                      sandboxId: id,
                      operationId: rec.opId!,
                      outcome: "compute-absent",
                      computeStopped: true,
                      absenceVerified: true,
                      checkpointAvailable: false,
                    }
                  : {
                      sandboxId: id,
                      operationId: rec.opId!,
                      checkpointKind: "pristine",
                      checkpointId: `cp-${step}`,
                      computeStopped: true,
                    },
              ),
            )
            rec.status = done.status === "recovery-required" ? "recovery-required" : "stopped"
          }
        }

        // Verify exact active sandbox count invariant for every user.
        for (const u of users) {
          const q = await Effect.runPromise(hub.quotaOf(u))
          const expectedActive = [...known.values()].filter(
            (v) => v.ownerId === u.id && (v.status === "ready" || v.status === "stopping"),
          ).length
          expect(q.activeSandboxes, `seed=${rng.seed} trial=${trial} step=${step} user=${u.login}`).toBe(expectedActive)
          if (u.role !== "maintainer") {
            expect(q.activeSandboxes).toBeLessThanOrEqual(q.maxSandboxes)
            expect(q.forksToday).toBeLessThanOrEqual(q.maxForksPerDay)
          }
        }
      }
    }
  })

  // 14
  it("property: blocksCloudPurchase matches the exact (POST, non-enabled, purchase-path) boolean truth table", () => {
    const rng = makeRng(14)
    const methods = ["GET", "HEAD", "POST", "PUT", "DELETE", "PATCH"] as const
    const paths = [
      "/api/billing/checkout",
      "/api/cloud",
      "/api/cloud/gift",
      "/api/cloud/gift/fork",
      "/api/billing/webhook",
      "/api/billing/account",
      "/api/session",
      "/api/cloud/",
    ] as const
    const policies: ReadonlyArray<unknown> = [
      undefined,
      null,
      "",
      "waitlist",
      "enabled",
      "ENABLED",
      "enabled ",
      "true",
      true,
      1,
    ]
    for (let trial = 0; trial < 300; trial++) {
      const method = rng.pick(methods)
      const path = rng.pick(paths)
      const policy = rng.pick(policies)
      const req = new Request(`https://smithers.sh${path}`, { method })
      const expected =
        method === "POST" &&
        policy !== "enabled" &&
        (path === "/api/billing/checkout" || path === "/api/cloud")
      expect(
        blocksCloudPurchase(req, policy),
        `seed=${rng.seed} method=${method} path=${path} policy=${String(policy)}`,
      ).toBe(expected)
    }
  })

  // 15
  it("property: BoxStorageScope descriptors round-trip through props and BoxStorageIdentity never mutates after first bind", () => {
    const rng = makeRng(15)
    const idChars = "abcdefghijklmnopqrstuvwxyz0123456789._-"
    for (let trial = 0; trial < 180; trial++) {
      const sandboxId = `sb-${rng.string(idChars, 1, 24)}`
      const actor = rng.string(idChars, 1, 20)
      const hasRepo = rng.bool(0.6)
      const org = `org${rng.int(0, 99)}`
      const repo = `repo-${rng.int(0, 99)}`
      const repoIds = hasRepo ? [`${org}/${repo}`] : []
      const desc = executionDescriptor({ sandboxId, actor, repoIds })
      expect(desc, `seed=${rng.seed} trial=${trial}`).toBeDefined()
      expect(executionFromProps(executionProps(desc!)), `seed=${rng.seed} trial=${trial}`).toEqual(desc)

      const sb: Sandbox = {
        id: sandboxId,
        kind: hasRepo ? "repo" : "empty",
        repo: hasRepo ? { org, repo, defaultBranch: "main" } : null,
        branch: "main",
        isMain: false,
        parentSandboxId: null,
        ownerId: `gh:${actor}`,
        ownerLogin: actor,
        status: "ready",
        headCommit: null,
        commits: [],
        lease: emptyLease(),
        createdAt: 1,
        updatedAt: 1,
      }
      const identity = new BoxStorageIdentity()
      expect(identity.bind(sb, desc)).toBe(true)
      const driftedActor = `${actor}-alt`
      expect(identity.bind(sb, { sandboxId, actor: driftedActor, repoIds })).toBe(false)
      expect(identity.binding?.actor).toBe(actor)
    }
  })

  // 16
  it("property: validStopReceipt and validComputeAbsentReceipt are strictly disjoint and union to validStopOutcome", () => {
    const rng = makeRng(16)
    const kinds = ["pristine", "sfs", "snapshot", "local", "other"] as const
    for (let trial = 0; trial < 300; trial++) {
      const sandboxId = `sb-${rng.hex(6)}`
      const operationId = `op-${rng.hex(6)}`
      const candidate: Record<string, unknown> = {
        sandboxId: rng.bool(0.85) ? sandboxId : "sb-wrong",
        operationId: rng.bool(0.85) ? operationId : "op-wrong",
        computeStopped: rng.bool(0.85),
      }
      if (rng.bool(0.5)) candidate["outcome"] = rng.bool(0.7) ? "compute-absent" : "stopped"
      if (rng.bool(0.5)) candidate["absenceVerified"] = rng.bool(0.7)
      if (rng.bool(0.5)) candidate["checkpointAvailable"] = rng.bool(0.5)
      if (rng.bool(0.5)) candidate["checkpointKind"] = rng.pick(kinds)
      if (rng.bool(0.5)) candidate["checkpointId"] = rng.bool(0.8) ? `cp-${rng.hex(8)}` : ""
      if (rng.bool(0.5)) candidate["checkpointImage"] = rng.bool(0.8) ? "img:v1" : ""
      if (rng.bool(0.5)) candidate["checkpointSize"] = rng.pick([-1, 0, 1024, 1.5, NaN])

      const isStop = validStopReceipt(candidate, sandboxId, operationId)
      const isAbsent = validComputeAbsentReceipt(candidate, sandboxId, operationId)
      const isOutcome = validStopOutcome(candidate, sandboxId, operationId)
      expect(isStop && isAbsent, `seed=${rng.seed} trial=${trial}`).toBe(false)
      expect(isOutcome, `seed=${rng.seed} trial=${trial}`).toBe(isStop || isAbsent)
    }
  })

  // 17
  it("property: RequestTelemetry route, method, and HTTP status classifiers are total and map exclusively to fixed allowlists", () => {
    const rng = makeRng(17)
    const allowedRoutes = new Set([
      "/api/health",
      "/api/cloud",
      "/api/waitlist/join",
      "/api/billing/account",
      "/api/billing/checkout",
      "/api/billing/webhook",
      "/api/cloud/gift",
      "/api/cloud/gift/activate",
      "/api/cloud/gift/fork",
      "/auth/*",
      "/hub/*",
      "/api/*",
      "/internal/*",
      "unknown",
    ])
    const exactRoutes = [
      "/api/health",
      "/api/cloud",
      "/api/waitlist/join",
      "/api/billing/account",
      "/api/billing/checkout",
      "/api/billing/webhook",
      "/api/cloud/gift",
      "/api/cloud/gift/activate",
      "/api/cloud/gift/fork",
    ] as const
    const allowedMethods = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "OTHER"])

    for (let trial = 0; trial < 300; trial++) {
      const exact = rng.pick(exactRoutes)
      expect(requestRoute(exact)).toBe(exact)

      const tail = `seg_${rng.hex(8)}`
      const prefix = rng.pick(["/", "/api/", "/auth/", "/api/auth/", "/v1/", "/api/hub/", "/internal/", "/org/"])
      const route = requestRoute(`${prefix}${tail}/${rng.hex(4)}`)
      expect(allowedRoutes.has(route), `seed=${rng.seed} route=${route}`).toBe(true)
      expect(route.includes(tail), `seed=${rng.seed} dynamic segment echoed`).toBe(false)

      const method = requestMethod(rng.pick(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS", "TRACE", "PROPFIND"]))
      expect(allowedMethods.has(method)).toBe(true)

      const code = rng.int(100, 599)
      const expectedCat =
        code >= 500
          ? "infrastructure"
          : code === 429
            ? "quota"
            : code === 401 || code === 403
              ? "policy"
              : code >= 400
                ? "invalid_request"
                : code === 101
                  ? "upgraded"
                  : "success"
      expect(httpCategory(code), `seed=${rng.seed} status=${code}`).toBe(expectedCat)
    }
  })

  // 18
  it("property: verifiedSfsGeneration returns the exact generation iff every field across native 3-tuple and Hub readback agrees", () => {
    const rng = makeRng(18)
    for (let trial = 0; trial < 250; trial++) {
      const sandboxId = `sb-${rng.hex(6)}`
      const repoId = `org-${rng.int(0, 9)}/repo-${rng.int(0, 9)}`
      const generation = rng.int(1, 50_000)
      const baseCommitId = `c-${rng.hex(12)}`

      const native: Array<Record<string, unknown>> = [
        { sandboxId, hydratedOk: true },
        { generation },
        { repoId, baseCommitId },
      ]
      const remote: Record<string, unknown> = {
        sandboxId,
        generation,
        mounts: [{ repoId, baseCommitId }],
      }

      expect(verifiedSfsGeneration(native, remote, sandboxId, repoId), `seed=${rng.seed} trial=${trial}`).toBe(
        generation,
      )

      const fault = trial % 7
      if (fault === 0) native[0]!["hydratedOk"] = false
      else if (fault === 1) native[1]!["generation"] = 0
      else if (fault === 2) remote["generation"] = generation + 1
      else if (fault === 3) native[2]!["baseCommitId"] = ""
      else if (fault === 4) remote["mounts"] = [{ repoId, baseCommitId }, { repoId, baseCommitId }]
      else if (fault === 5) remote["mounts"] = [{ repoId, baseCommitId: "wrong-commit" }]
      else native.pop()

      expect(
        verifiedSfsGeneration(native, remote, sandboxId, repoId),
        `seed=${rng.seed} trial=${trial} fault=${fault}`,
      ).toBeUndefined()
    }
  })

  // 19
  it("property: canary alert builders enforce the 4000-char Telegram cap and accurate Slack overflow counts across random transition batches", () => {
    const rng = makeRng(19)
    for (let trial = 0; trial < 150; trial++) {
      const count = rng.int(1, 35)
      const transitions: Array<ProbeStateTransition> = Array.from({ length: count }, (_, i) => {
        const kind = rng.pick(["green_to_red", "repeat_red", "red_to_green"] as const)
        return {
          probeId: `probe-${i}-${rng.hex(4)}`,
          probeName: `Probe ${i}`,
          group: "homepage",
          url: `https://smithers.sh/${i}`,
          kind,
          previousStatus: kind === "red_to_green" ? "failing" : "suspect",
          nextStatus: kind === "red_to_green" ? "healthy" : "failing",
          consecutiveFailures: kind === "red_to_green" ? 0 : rng.int(1, 10),
          durationMs: rng.int(1, 9_999),
          status: rng.bool(0.8) ? rng.pick([200, 500, 502, 503]) : null,
          error: kind === "red_to_green" ? null : rng.string("abcdef0123456789 ", 10, 320),
        }
      })
      const report: CanaryReport = {
        schemaVersion: 1,
        runId: `r-${trial}`,
        startedAt: "2026-12-18T12:00:00.000Z",
        finishedAt: "2026-12-18T12:00:01.000Z",
        timestampMs: 1_797_595_200_000,
        durationMs: 500,
        vantage: "fuzz",
        overall: "red",
        counts: { total: count, passed: 0, failed: count, criticalFailed: count, slaBreached: 0, timedOut: 0 },
        probes: [],
      }
      const batch: CanaryAlertBatch = {
        alertId: `a-${trial}`,
        at: report.timestampMs,
        vantage: "fuzz",
        overall: "red",
        kind: rng.pick(["degraded", "recovery", "mixed"] as const),
        transitions,
        summary: "summary",
        counts: report.counts,
      }

      const slack = buildSlackPayload(batch, report)
      if (count > 12) {
        expect(slack.text, `seed=${rng.seed} trial=${trial}`).toContain(`…and ${count - 12} more.`)
      } else {
        expect(slack.text, `seed=${rng.seed} trial=${trial}`).not.toContain("…and ")
      }

      const telegram = buildTelegramText(batch, report)
      expect(telegram.length, `seed=${rng.seed} trial=${trial}`).toBeLessThanOrEqual(4000)
      expect(telegram.length, `seed=${rng.seed} trial=${trial}`).toBeGreaterThan(0)
    }
  })

  // 20
  it("property: LocalStore preserves preference invariants across migrations/corruptions and isolates pending changeset IDs across arbitrary tuple keys", () => {
    const rng = makeRng(20)
    const local = new MemoryStorage()
    const session = new MemoryStorage()
    vi.stubGlobal("localStorage", local)
    vi.stubGlobal("sessionStorage", session)

    const users = ["gh:1", "gh:1:a", "gh:2"] as const
    const boxes = ["sb-1", "a:sb-1", "sb-2"] as const
    const titles = ["fix", "fix:v2", "a:b/c"] as const
    const activeIds = new Map<string, string>()

    for (let step = 0; step < 180; step++) {
      const action = rng.int(0, 4)
      if (action === 0) {
        const open = rng.bool(0.5)
        saveLocalPreferences({ sidebarOpen: open })
        expect(loadLocalPreferences(), `seed=${rng.seed} step=${step}`).toEqual({ sidebarOpen: open })
        expect(local.getItem("smithers.sh.local.v1")).toBeNull()
      } else if (action === 1) {
        const legacyOpen = rng.bool(0.5)
        local.removeItem("smithers.sh.preferences.v1")
        local.setItem("smithers.sh.local.v1", rng.bool(0.7) ? JSON.stringify({ sidebarOpen: legacyOpen }) : "{broken")
        const loaded = loadLocalPreferences()
        expect(typeof loaded.sidebarOpen, `seed=${rng.seed} step=${step}`).toBe("boolean")
        expect(local.getItem("smithers.sh.local.v1")).toBeNull()
      } else if (action <= 3) {
        const u = rng.pick(users)
        const sb = rng.pick(boxes)
        const title = rng.pick(titles)
        const tupleKey = JSON.stringify([u, sb, title])
        const res = pendingChangesetRequest(u, sb, title, null)
        expect(res.requestId, `seed=${rng.seed} step=${step}`).toMatch(/^[a-f0-9-]{36}$/)
        const prev = activeIds.get(tupleKey)
        if (prev !== undefined) {
          expect(res.requestId, `seed=${rng.seed} step=${step}`).toBe(prev)
        } else {
          // Must not collide with any distinct active tuple even when delimiter ':' appears in fields.
          expect(Array.from(activeIds.values()).includes(res.requestId), `seed=${rng.seed} step=${step}`).toBe(false)
          activeIds.set(tupleKey, res.requestId)
        }
      } else {
        const u = rng.pick(users)
        const sb = rng.pick(boxes)
        const title = rng.pick(titles)
        settleChangesetRequest(u, sb, title)
        activeIds.delete(JSON.stringify([u, sb, title]))
      }
    }
  })
})
