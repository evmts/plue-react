/**
 * Flow 2: Verify commitment accomplishment against structured evidence.
 *
 * Runs on agent stop (control.run.completed/failed/cancelled) or on-demand.
 * Agent stop alone never proves done. Each evidence item is scoped to a
 * specific commitment by id. Failed/incomplete evidence never marks done.
 * Contradiction → disputed. Agent claims always disputed until user confirms.
 * Explicit dispute persists until human resolves. Idempotent by evidence id.
 *
 * Library catalog entries:
 * - `@smthrs/flow`: Flow.make, Action.make
 * - `@smthrs/plan`: Node.capture
 * - `effect`: Schema, Effect
 */
import { Action, Fault, Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { Effect, Schema } from "effect"
import {
  byOwner,
  type Commitment,
  type CommitmentFile,
  defaultStorePath,
  effectiveStatus,
  isOutstanding,
  loadFile,
  MAX_EVIDENCE_PER_COMMITMENT,
  OverrideVerdict,
  saveFile,
  withLock
} from "../commitment-extract/store.ts"

const implementationVersion = "commitment-verify/v3"

export const Request = Schema.Struct({
  evidence: Schema.Array(Schema.Struct({
    id: Schema.String,
    commitmentId: Schema.String,
    type: Schema.Literals(["pass", "fail", "partial", "claim", "dispute"]),
    ref: Schema.String,
    detail: Schema.String,
    timestamp: Schema.String
  })),
  agentRunSettled: Schema.optional(Schema.Literals(["completed", "failed", "cancelled"])),
  commitmentIds: Schema.optional(Schema.Array(Schema.String)),
  runId: Schema.optional(Schema.String),
  overrides: Schema.optional(Schema.Array(Schema.Struct({
    commitmentId: Schema.String,
    verdict: OverrideVerdict,
    timestamp: Schema.String
  })))
})
export type Request = typeof Request.Type

export const CommitmentSummary = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  owner: Schema.Literals(["user", "agent"]),
  status: Schema.String,
  effectiveStatus: Schema.String,
  context: Schema.String,
  evidence: Schema.Array(Schema.Struct({
    id: Schema.String,
    type: Schema.String,
    ref: Schema.String,
    detail: Schema.String
  })),
  reason: Schema.String
})

export const VerifyResult = Schema.Struct({
  outstanding: Schema.Array(CommitmentSummary),
  accomplished: Schema.Array(CommitmentSummary),
  disputed: Schema.Array(CommitmentSummary),
  userOutstanding: Schema.Array(CommitmentSummary),
  agentOutstanding: Schema.Array(CommitmentSummary)
})
export type VerifyResult = typeof VerifyResult.Type

export class VerifyFailed extends Schema.TaggedError<VerifyFailed>()("commitment/VerifyFailed", {
  message: Schema.String
}) {}

// The stored error has no retry code. Ask for input or store repair before replay.
Fault.register("commitment/VerifyFailed", "user")

export const verifyCommitments = (
  file: CommitmentFile,
  request: Request,
  timestamp: string
): { file: CommitmentFile; result: VerifyResult } => {
  if (request.evidence.length > MAX_EVIDENCE_PER_COMMITMENT * 10) {
    throw new Error(
      `Evidence input too large (${request.evidence.length} items, max ${MAX_EVIDENCE_PER_COMMITMENT * 10})`
    )
  }
  const commitments = file.commitments.map((c) => ({
    ...c,
    evidence: [...c.evidence],
    verificationHistory: [...c.verificationHistory],
    userOverride: c.userOverride !== null ? { ...c.userOverride } : null
  }))

  if (request.overrides !== undefined) {
    for (const override of request.overrides) {
      const c = commitments.find((x) => x.id === override.commitmentId)
      if (c === undefined) continue
      if (override.verdict === "open") {
        if (c.userOverride !== null) {
          c.verificationHistory.push({
            verdict: "open",
            reason: `Reopened (was ${c.userOverride.verdict})`,
            evidenceIds: [],
            timestamp: override.timestamp
          })
        }
        c.status = "open"
        c.userOverride = null
      } else {
        const isDuplicate = c.userOverride !== null &&
          c.userOverride.verdict === override.verdict &&
          c.userOverride.timestamp === override.timestamp
        if (!isDuplicate) {
          c.userOverride = { verdict: override.verdict, timestamp: override.timestamp }
        }
      }
      c.updatedAt = override.timestamp
    }
  }

  const scopedIds = request.commitmentIds !== undefined ? new Set(request.commitmentIds) : null
  const evidenceByCommitment = new Map<string, Array<{ id: string; type: string }>>()

  for (const e of request.evidence) {
    const c = commitments.find((x) => x.id === e.commitmentId)
    if (c === undefined) continue
    if (c.evidence.some((existing) => existing.id === e.id)) continue
    if (c.evidence.length >= MAX_EVIDENCE_PER_COMMITMENT) {
      throw new Error(`Evidence limit reached for commitment ${c.id} (max ${MAX_EVIDENCE_PER_COMMITMENT})`)
    }
    c.evidence.push({
      id: e.id,
      commitmentId: e.commitmentId,
      type: e.type,
      ref: e.ref,
      detail: e.detail,
      timestamp: e.timestamp
    })
    let list = evidenceByCommitment.get(e.commitmentId)
    if (list === undefined) {
      list = []
      evidenceByCommitment.set(e.commitmentId, list)
    }
    list.push({ id: e.id, type: e.type })
  }

  const runTag = request.runId !== undefined ? { runId: request.runId } : {}

  for (const c of commitments) {
    if (c.userOverride !== null) continue
    if (c.status === "cancelled" || c.status === "superseded") continue

    const newEvidence = evidenceByCommitment.get(c.id)
    const inScope = scopedIds?.has(c.id) === true

    if (
      newEvidence === undefined && request.agentRunSettled !== undefined && c.owner === "agent" && inScope &&
      c.status === "open"
    ) {
      if (request.runId !== undefined && c.verificationHistory.some((v) => v.runId === request.runId)) continue
      c.status = "uncertain"
      c.verificationHistory.push({
        verdict: "uncertain",
        reason: `Agent run ${request.agentRunSettled} with no scoped evidence`,
        evidenceIds: [],
        timestamp,
        ...runTag
      })
      c.updatedAt = timestamp
      continue
    }

    if (newEvidence === undefined) continue

    if (c.status === "disputed") continue

    const allEvidence = c.evidence
    const hasAnyFail = allEvidence.some((e) => e.type === "fail")
    const hasAnyPass = allEvidence.some((e) => e.type === "pass")
    const newHasFail = newEvidence.some((e) => e.type === "fail")
    const newHasPass = newEvidence.some((e) => e.type === "pass")
    const newHasClaim = newEvidence.some((e) => e.type === "claim")
    const newHasDispute = newEvidence.some((e) => e.type === "dispute")
    const newHasPartial = newEvidence.some((e) => e.type === "partial")
    const eIds = newEvidence.map((e) => e.id)

    if (newHasDispute) {
      c.status = "disputed"
      c.verificationHistory.push({
        verdict: "disputed",
        reason: "Explicit dispute",
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    } else if (hasAnyFail && hasAnyPass) {
      c.status = "disputed"
      c.verificationHistory.push({
        verdict: "disputed",
        reason: "Contradictory evidence: both pass and fail in history",
        evidenceIds: allEvidence.map((e) => e.id),
        timestamp,
        ...runTag
      })
    } else if (newHasFail) {
      c.status = "open"
      c.verificationHistory.push({
        verdict: "open",
        reason: `Evidence shows failure`,
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    } else if (newHasClaim && c.owner === "agent") {
      c.status = "disputed"
      c.verificationHistory.push({
        verdict: "disputed",
        reason: "Agent self-attestation requires user confirmation",
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    } else if (newHasPass && c.owner === "agent" && request.agentRunSettled !== undefined) {
      c.status = "disputed"
      c.verificationHistory.push({
        verdict: "disputed",
        reason: `Agent run ${request.agentRunSettled}; pass evidence present but agent stop does not prove done`,
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    } else if (newHasPass && !newHasPartial && !newHasFail) {
      c.status = "accomplished"
      c.verificationHistory.push({
        verdict: "accomplished",
        reason: `Pass evidence confirmed`,
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    } else if (newHasPartial) {
      c.status = "uncertain"
      c.verificationHistory.push({
        verdict: "uncertain",
        reason: "Partial evidence only",
        evidenceIds: eIds,
        timestamp,
        ...runTag
      })
    }

    c.updatedAt = timestamp
  }

  const toSummary = (c: Commitment): typeof CommitmentSummary.Type => {
    const lastV = c.verificationHistory.length > 0 ? c.verificationHistory[c.verificationHistory.length - 1] : undefined
    return {
      id: c.id,
      text: c.text,
      owner: c.owner,
      status: c.status,
      effectiveStatus: effectiveStatus(c),
      context: c.context,
      evidence: c.evidence.map((e) => ({ id: e.id, type: e.type, ref: e.ref, detail: e.detail })),
      reason: lastV?.reason ?? (c.status === "open" ? "No verification yet" : c.status)
    }
  }

  const outstanding = commitments.filter(isOutstanding).map(toSummary)
  const accomplished = commitments.filter((c) => effectiveStatus(c) === "accomplished").map(toSummary)
  const disputed = commitments.filter((c) => effectiveStatus(c) === "disputed").map(toSummary)
  const userOutstanding = byOwner(commitments, "user").filter(isOutstanding).map(toSummary)
  const agentOutstanding = byOwner(commitments, "agent").filter(isOutstanding).map(toSummary)

  return {
    file: { ...file, version: 1, commitments },
    result: { outstanding, accomplished, disputed, userOutstanding, agentOutstanding }
  }
}

export const Verify = Action.make("commitment-verify/run", {
  implementationVersion,
  payload: Request,
  success: VerifyResult,
  error: VerifyFailed,
  nondeterministic: true
})

export const layer = Verify.toLayer(
  (request) =>
    Effect.try({
      try: () => {
        const path = defaultStorePath()
        return withLock(path, () => {
          const existing = loadFile(path)
          const now = new Date().toISOString()
          const { file, result } = verifyCommitments(existing, request, now)
          saveFile(path, file)
          return result
        })
      },
      catch: (error) => new VerifyFailed({ message: String(error) })
    }),
  { implementationVersion }
)

const TERMINAL_KINDS = new Set(["control.run.completed", "control.run.failed", "control.run.cancelled"])

export const onRunSettled = (
  event: { kind: string; runId?: string; sequence: number; occurredAt: number; payload?: unknown },
  expectedRunId: string,
  commitmentIds: ReadonlyArray<string>,
  evidence: Request["evidence"],
  launch: (payload: Request) => void
): void => {
  if (!TERMINAL_KINDS.has(event.kind)) return
  if (commitmentIds.length === 0) return
  if (!expectedRunId) return
  if (event.runId !== expectedRunId) return
  const settled = event.kind.replace("control.run.", "") as "completed" | "failed" | "cancelled"
  const scopedSet = new Set(commitmentIds)
  const scopedEvidence = evidence.filter((e) => scopedSet.has(e.commitmentId))
  launch({
    evidence: scopedEvidence,
    agentRunSettled: settled,
    commitmentIds: [...commitmentIds],
    runId: expectedRunId
  })
}

export default Flow.make("commitment-verify", {
  description: "Verify commitment accomplishment against structured evidence. Runs on agent stop or on-demand.",
  capabilities: ["fs:read:.flows/commitments.json", "fs:write:.flows/commitments.json"],
  effects: {
    reads: [".flows/commitments.json"],
    writes: [".flows/commitments.json"],
    mode: "expected",
    onConflict: "serialize",
    tier: "compensable"
  },
  modelInvocable: false,
  payload: Request,
  success: VerifyResult,
  error: VerifyFailed,
  body: Node.capture({ implementationVersion }, (input) => Verify.call(input))
})
