import { Schema } from "effect"
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

export const Owner = Schema.Literals(["user", "agent"])
export type Owner = typeof Owner.Type

export const Status = Schema.Literals([
  "open",
  "accomplished",
  "uncertain",
  "disputed",
  "cancelled",
  "superseded"
])
export type Status = typeof Status.Type

export const EvidenceEntry = Schema.Struct({
  id: Schema.String,
  commitmentId: Schema.String,
  type: Schema.Literals(["pass", "fail", "partial", "claim", "dispute"]),
  ref: Schema.String,
  detail: Schema.String,
  timestamp: Schema.String
})
export type EvidenceEntry = typeof EvidenceEntry.Type

export const VerificationEntry = Schema.Struct({
  verdict: Status,
  reason: Schema.String,
  evidenceIds: Schema.Array(Schema.String),
  timestamp: Schema.String,
  runId: Schema.optional(Schema.String)
})

export const OverrideVerdict = Schema.Literals(["accomplished", "disputed", "cancelled", "open"])

export const Commitment = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  owner: Owner,
  status: Status,
  context: Schema.String,
  source: Schema.String,
  messageId: Schema.String,
  createdAt: Schema.String,
  updatedAt: Schema.String,
  supersededBy: Schema.NullOr(Schema.String),
  cancelledReason: Schema.NullOr(Schema.String),
  evidence: Schema.Array(EvidenceEntry),
  verificationHistory: Schema.Array(VerificationEntry),
  userOverride: Schema.NullOr(Schema.Struct({
    verdict: OverrideVerdict,
    timestamp: Schema.String
  }))
})
export type Commitment = typeof Commitment.Type

export const CommitmentFile = Schema.Struct({
  version: Schema.Literal(1),
  commitments: Schema.Array(Commitment),
  processedMessages: Schema.Array(Schema.String)
})
export type CommitmentFile = typeof CommitmentFile.Type

export const MAX_COMMITMENTS = 500
export const MAX_EVIDENCE_PER_COMMITMENT = 50
export const MAX_MESSAGE_TEXT = 16_384

export const emptyFile = (): CommitmentFile => ({ version: 1, commitments: [], processedMessages: [] })

export const effectiveStatus = (c: Commitment): Status => c.userOverride !== null ? c.userOverride.verdict : c.status

export const isOutstanding = (c: Commitment): boolean => {
  const s = effectiveStatus(c)
  return s === "open" || s === "uncertain" || s === "disputed"
}

export const byOwner = (cs: ReadonlyArray<Commitment>, owner: Owner): ReadonlyArray<Commitment> =>
  cs.filter((c) => c.owner === owner)

export const defaultStorePath = (): string => process.env["COMMITMENT_STORE"] ?? ".flows/commitments.json"

export const loadFile = (path: string): CommitmentFile => {
  try {
    const text = readFileSync(path, "utf8")
    const parsed: unknown = JSON.parse(text)
    return Schema.decodeUnknownSync(CommitmentFile)(parsed)
  } catch (err: unknown) {
    if (err !== null && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return emptyFile()
    }
    throw err
  }
}

// Fail closed on EEXIST: if another writer holds the lock, throw instead of
// deleting their lock. After a crash, manually remove .flows/commitments.json.lock.
export const withLock = <A>(path: string, body: () => A): A => {
  const lockPath = path + ".lock"
  mkdirSync(dirname(lockPath), { recursive: true, mode: 0o700 })
  const fd = openSync(lockPath, "wx", 0o600)
  try {
    return body()
  } finally {
    closeSync(fd)
    try {
      unlinkSync(lockPath)
    } catch { /* A stale lock blocks subsequent writers. */ }
  }
}

export const saveFile = (path: string, file: CommitmentFile): void => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const json = JSON.stringify(file, null, 2)
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, json, { encoding: "utf8", mode: 0o600, flag: "wx" })
  try {
    renameSync(tmp, path)
  } catch (err) {
    try {
      unlinkSync(tmp)
    } catch { /* Preserve the original rename error. */ }
    throw err
  }
}
