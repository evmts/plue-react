/**
 * Commitment tracker: real flow execution on the in-memory engine.
 * Covers extraction (imperatives, please-prefixed, first-person, curly quotes,
 * quoted lines, fenced code, delegation, canonical dedup), cancellation,
 * supersession, verification (scoped structured evidence, disputed agent,
 * contradiction, prior pass+fail, user override, reopen, dispute persistence),
 * replay safety, and a synthetic smoke end-to-end.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto"
import { FlowEngine } from "@smthrs/engine"
import { Fault, Interpreter } from "@smthrs/flow"
import { Cause, Effect, Exit, Layer } from "effect"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

import CommitmentVerify, {
  layer as verifyLayer,
  onRunSettled,
  type Request as VerifyRequest
} from "../commitment-verify/flow.ts"
import CommitmentExtract, { ingestMessage, layer as extractLayer, type Request as ExtractRequest } from "./flow.ts"
import { loadFile, MAX_COMMITMENTS } from "./store.ts"

const tmp = mkdtempSync(join(tmpdir(), "commitment-test-"))
after(() => rmSync(tmp, { recursive: true, force: true }))

let testN = 0
const withStore = <A>(body: () => Promise<A>): Promise<A> => {
  const path = join(tmp, `store-${testN++}.json`)
  const prev = process.env["COMMITMENT_STORE"]
  process.env["COMMITMENT_STORE"] = path
  return body().finally(() => {
    if (prev === undefined) delete process.env["COMMITMENT_STORE"]
    else process.env["COMMITMENT_STORE"] = prev
  })
}

const extractEngine = () =>
  Interpreter.layerWithImplementations(CommitmentExtract, extractLayer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(NodeCrypto.layer)
  )

const verifyEngine = () =>
  Interpreter.layerWithImplementations(CommitmentVerify, verifyLayer).pipe(
    Layer.provideMerge(FlowEngine.layerMemory),
    Layer.provideMerge(NodeCrypto.layer)
  )

const doExtract = (payload: ExtractRequest, executionId: string) =>
  Effect.runPromiseExit(CommitmentExtract.execute(payload, { executionId }).pipe(Effect.provide(extractEngine())))

const doVerify = (payload: VerifyRequest, executionId: string) =>
  Effect.runPromiseExit(CommitmentVerify.execute(payload, { executionId }).pipe(Effect.provide(verifyEngine())))

const msg = (
  role: "user" | "agent",
  text: string,
  messageId: string,
  ts: string,
  context?: string
): ExtractRequest => ({
  message: { role, text, messageId, timestamp: ts, ...(context !== undefined ? { context } : {}) }
})

const ok = <A>(exit: Exit.Exit<A, unknown>): A => {
  assert.ok(Exit.isSuccess(exit), `Expected success: ${JSON.stringify(Exit.isFailure(exit) ? exit.cause : "")}`)
  return exit.value
}

// --- Extraction tests ---

test("extracts user first-person commitment", () =>
  withStore(async () => {
    const r = ok(
      await doExtract(msg("user", "I will fix the login bug by tomorrow.", "m1", "2026-12-21T00:00:01Z"), "e1")
    )
    assert.ok(r.added.length > 0)
  }))

test("extracts imperative as agent-owned commitment", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("user", "Fix the parser.", "m2", "2026-12-21T00:00:02Z"), "e2"))
    assert.ok(r.added.length > 0, "'Fix the parser.' must extract")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c = file.commitments.find((x) => x.id === r.added[0])
    assert.ok(c)
    assert.equal(c.owner, "agent")
  }))

test("extracts 'Please fix the parser.' as agent-owned", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("user", "Please fix the parser.", "m2b", "2026-12-21T00:00:02Z"), "e2b"))
    assert.ok(r.added.length > 0, "'Please fix the parser.' must extract")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c = file.commitments.find((x) => x.id === r.added[0])
    assert.ok(c)
    assert.equal(c.owner, "agent")
  }))

test("canonical dedup: 'Fix the parser' and 'Repair the parser' are same commitment", () =>
  withStore(async () => {
    const r1 = ok(await doExtract(msg("user", "Fix the parser.", "m2c", "2026-12-21T00:00:01Z", "ctx1"), "e2c"))
    assert.ok(r1.added.length > 0)
    const r2 = ok(await doExtract(msg("user", "Repair the parser.", "m2d", "2026-12-21T00:00:02Z", "ctx1"), "e2d"))
    assert.equal(r2.added.length, 0, "synonym 'repair' should dedup against 'fix'")
  }))

test("canonical dedup: 'I will fix the parser' deduplicates against 'I'll fix the parser' response", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will fix the parser.", "m2e", "2026-12-21T00:00:01Z", "ctx1"), "e2e"))
    const r = ok(await doExtract(msg("user", "I'll fix the parser.", "m2f", "2026-12-21T00:00:02Z", "ctx1"), "e2f"))
    assert.equal(r.added.length, 0, "rephrased first-person should dedup")
  }))

test("extracts agent first-person commitment", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("agent", "I'll implement the caching layer.", "m3", "2026-12-21T00:00:03Z"), "e3"))
    assert.ok(r.added.length > 0)
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments[0]!.owner, "agent")
  }))

test("handles curly apostrophes", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("agent", "I’ll deploy the fix today.", "m4", "2026-12-21T00:00:04Z"), "e4"))
    assert.ok(r.added.length > 0, "curly apostrophe I’ll must match")
  }))

test("skips quoted lines but extracts non-quoted", () =>
  withStore(async () => {
    const text = "> I'll deploy today.\nI'll check the parser."
    const r = ok(await doExtract(msg("agent", text, "m5", "2026-12-21T00:00:05Z"), "e5"))
    assert.ok(r.added.length > 0)
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const texts = file.commitments.map((c) => c.text)
    assert.ok(texts.some((t) => t.includes("check the parser")))
    assert.ok(!texts.some((t) => t.includes("deploy today")), "quoted line must not extract")
  }))

test("skips fenced code blocks", () =>
  withStore(async () => {
    const text = "Here's the plan:\n```\nI'll fix the bug\n```\nI'll review the PR."
    ok(await doExtract(msg("agent", text, "m6", "2026-12-21T00:00:06Z"), "e6"))
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const texts = file.commitments.map((c) => c.text)
    assert.ok(!texts.some((t) => t.includes("fix the bug")), "fenced must not extract")
    assert.ok(texts.some((t) => t.includes("review the PR")))
  }))

test("ignores delegated material", () =>
  withStore(async () => {
    const r = ok(
      await doExtract(msg("user", "You said you will fix the login bug.", "m7", "2026-12-21T00:00:07Z"), "e7")
    )
    assert.equal(r.added.length, 0)
  }))

test("ignores noise", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("user", "ok thanks", "m8", "2026-12-21T00:00:08Z"), "e8"))
    assert.equal(r.added.length, 0)
  }))

test("deduplicates by message id replay ledger", () =>
  withStore(async () => {
    const payload = msg("user", "I will refactor the database module.", "m9", "2026-12-21T00:00:09Z")
    const r1 = ok(await doExtract(payload, "e9a"))
    const r2 = ok(await doExtract(payload, "e9b"))
    assert.equal(r2.added.length, 0, "replayed messageId must not re-add")
    assert.equal(r2.total, r1.total)
  }))

test("does not auto-supersede merely similar tasks", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will fix the parser.", "m10", "2026-12-21T00:00:10Z", "ctx"), "e10a"))
    const r = ok(await doExtract(msg("user", "I will check the parser.", "m11", "2026-12-21T00:00:11Z", "ctx"), "e10b"))
    assert.equal(r.superseded.length, 0)
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments.filter((c) => c.status === "open").length, 2)
  }))

test("explicit supersession with 'actually' language", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will update the auth system.", "m12", "2026-12-21T00:00:12Z", "ctx"), "e12a"))
    const r = ok(
      await doExtract(
        msg("user", "Actually, I'll update the auth system with new tokens.", "m13", "2026-12-21T00:00:13Z", "ctx"),
        "e12b"
      )
    )
    assert.ok(r.superseded.length > 0, "'actually' should supersede")
  }))

test("cancel message cancels matching commitment in same context", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will migrate the old schema.", "m14", "2026-12-21T00:00:14Z", "ctx"), "e14a"))
    const r = ok(
      await doExtract(msg("user", "Cancel migrate the old schema.", "m15", "2026-12-21T00:00:15Z", "ctx"), "e14b")
    )
    assert.ok(r.cancelled.length > 0)
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.ok(file.commitments.some((c) => c.status === "cancelled"))
  }))

test("cancel does not affect different context", () =>
  withStore(async () => {
    ok(
      await doExtract(
        msg("user", "I will migrate the old schema.", "m14c", "2026-12-21T00:00:14Z", "project-a"),
        "e14c"
      )
    )
    const r = ok(
      await doExtract(
        msg("user", "Cancel migrate the old schema.", "m15c", "2026-12-21T00:00:15Z", "project-b"),
        "e14d"
      )
    )
    assert.equal(r.cancelled.length, 0, "cancel must be scoped to same context")
  }))

test("replay after cancellation does not re-add", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will migrate the old schema.", "m16", "2026-12-21T00:00:16Z"), "e16a"))
    ok(await doExtract(msg("user", "Cancel migrate the old schema.", "m17", "2026-12-21T00:00:17Z"), "e16b"))
    const r = ok(await doExtract(msg("user", "I will migrate the old schema.", "m16", "2026-12-21T00:00:16Z"), "e16c"))
    assert.equal(r.added.length, 0, "replayed cancelled message must not re-add")
  }))

test("stores source as specific sentence, not whole message", () =>
  withStore(async () => {
    const r = ok(
      await doExtract(
        msg("user", "Hey there. I will fix the login bug. See you later.", "m18", "2026-12-21T00:00:18Z"),
        "e18"
      )
    )
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c = file.commitments.find((x) => x.id === r.added[0])
    assert.ok(c)
    assert.ok(!c.source.includes("Hey there"))
    assert.ok(!c.source.includes("See you later"))
  }))

test("context is included in commitment record", () =>
  withStore(async () => {
    const r = ok(
      await doExtract(msg("user", "I will fix the auth module.", "m19", "2026-12-21T00:00:19Z", "auth-task"), "e19")
    )
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c = file.commitments.find((x) => x.id === r.added[0])
    assert.ok(c)
    assert.equal(c.context, "auth-task")
  }))

// --- Verification tests ---

test("scoped pass evidence marks user commitment accomplished", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will deploy staging tonight.", "m20", "2026-12-21T00:00:20Z"), "v20a"))
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev1",
          commitmentId: cid,
          type: "pass",
          ref: "deploy-log",
          detail: "Deployed staging",
          timestamp: "2026-12-21T23:00:00Z"
        }]
      }, "v20b")
    )
    assert.ok(vr.accomplished.some((c) => c.id === cid))
  }))

test("agent stop with pass evidence is disputed, not accomplished", () =>
  withStore(async () => {
    const ex = ok(
      await doExtract(
        msg("agent", "I'll implement the caching layer for the API.", "m21", "2026-12-21T00:00:21Z"),
        "v21a"
      )
    )
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev2",
          commitmentId: cid,
          type: "pass",
          ref: "git-diff",
          detail: "Added caching layer",
          timestamp: "2026-12-21T01:00:00Z"
        }],
        agentRunSettled: "completed",
        commitmentIds: [cid]
      }, "v21b")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid))
    assert.ok(!vr.accomplished.some((c) => c.id === cid))
  }))

test("agent self-attestation (claim) is always disputed", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("agent", "I'll fix the broken tests.", "m22", "2026-12-21T00:00:22Z"), "v22a"))
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev3",
          commitmentId: cid,
          type: "claim",
          ref: "agent-msg",
          detail: "I fixed the tests",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v22b")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid))
  }))

test("fail evidence keeps commitment open, not accomplished", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will test the parser.", "m23", "2026-12-21T00:00:23Z"), "v23a"))
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev4",
          commitmentId: cid,
          type: "fail",
          ref: "ci-log",
          detail: "Parser tests FAILED",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v23b")
    )
    assert.ok(vr.outstanding.some((c) => c.id === cid))
    assert.ok(!vr.accomplished.some((c) => c.id === cid))
  }))

test("contradictory pass+fail evidence is disputed", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will update the docs.", "m24", "2026-12-21T00:00:24Z"), "v24a"))
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [
          {
            id: "ev5a",
            commitmentId: cid,
            type: "pass",
            ref: "commit",
            detail: "Docs updated",
            timestamp: "2026-12-21T01:00:00Z"
          },
          {
            id: "ev5b",
            commitmentId: cid,
            type: "fail",
            ref: "review",
            detail: "Docs still wrong",
            timestamp: "2026-12-21T02:00:00Z"
          }
        ]
      }, "v24b")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid))
  }))

test("prior pass then later fail becomes disputed", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will update the config.", "m24b", "2026-12-21T00:00:24Z"), "v24c"))
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "ev5c",
          commitmentId: cid,
          type: "pass",
          ref: "commit",
          detail: "Config updated",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v24d")
    )
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev5d",
          commitmentId: cid,
          type: "fail",
          ref: "test",
          detail: "Config broke tests",
          timestamp: "2026-12-21T02:00:00Z"
        }]
      }, "v24e")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid), "prior pass then fail must be disputed")
  }))

test("scoped agent stop only affects commitmentIds, not all agents", () =>
  withStore(async () => {
    const ex1 = ok(await doExtract(msg("agent", "I'll fix the linter config.", "m30a", "2026-12-21T00:00:30Z"), "v30a"))
    const ex2 = ok(await doExtract(msg("agent", "I'll add error handling.", "m30b", "2026-12-21T00:00:30Z"), "v30b"))
    const cid1 = ex1.added[0]!
    const cid2 = ex2.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [],
        agentRunSettled: "completed",
        commitmentIds: [cid1]
      }, "v30c")
    )
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c1 = file.commitments.find((c) => c.id === cid1)!
    const c2 = file.commitments.find((c) => c.id === cid2)!
    assert.equal(c1.status, "uncertain", "scoped commitment should be uncertain")
    assert.equal(c2.status, "open", "unscoped commitment must stay open")
  }))

test("user commitment stays open on agent stop", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will update the README.", "m29", "2026-12-21T00:00:29Z"), "v29a"))
    ok(await doVerify({ evidence: [], agentRunSettled: "completed" }, "v29b"))
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const userC = file.commitments.find((c) => c.owner === "user")!
    assert.equal(userC.status, "open")
  }))

test("user override changes disputed to accomplished", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("agent", "I'll fix the CI pipeline.", "m26", "2026-12-21T00:00:26Z"), "v26a"))
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "ev6",
          commitmentId: cid,
          type: "pass",
          ref: "ci",
          detail: "CI green",
          timestamp: "2026-12-21T01:00:00Z"
        }],
        agentRunSettled: "completed",
        commitmentIds: [cid]
      }, "v26b")
    )
    const vr = ok(
      await doVerify({
        evidence: [],
        overrides: [{ commitmentId: cid, verdict: "accomplished", timestamp: "2026-12-21T02:00:00Z" }]
      }, "v26c")
    )
    assert.ok(vr.accomplished.some((c) => c.id === cid))
  }))

test("user reopen allows new evidence to change status", () =>
  withStore(async () => {
    const ex = ok(
      await doExtract(msg("agent", "I'll refactor the database layer.", "m27", "2026-12-21T00:00:27Z"), "v27a")
    )
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "ev7",
          commitmentId: cid,
          type: "claim",
          ref: "agent",
          detail: "Done",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v27b")
    )
    ok(
      await doVerify({
        evidence: [],
        overrides: [{ commitmentId: cid, verdict: "open", timestamp: "2026-12-21T02:00:00Z" }]
      }, "v27c")
    )
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev7b",
          commitmentId: cid,
          type: "pass",
          ref: "tests",
          detail: "All tests pass",
          timestamp: "2026-12-21T03:00:00Z"
        }]
      }, "v27d")
    )
    assert.ok(vr.accomplished.some((c) => c.id === cid), "after reopen + pass evidence should accomplish")
  }))

test("explicit dispute persists until human resolves", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will deploy the service.", "m28a", "2026-12-21T00:00:28Z"), "v28a"))
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "ev8a",
          commitmentId: cid,
          type: "dispute",
          ref: "review",
          detail: "Disputed",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v28b")
    )
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev8b",
          commitmentId: cid,
          type: "partial",
          ref: "log",
          detail: "Partial deploy",
          timestamp: "2026-12-21T02:00:00Z"
        }]
      }, "v28c")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid), "disputed must persist until human resolves")
  }))

test("evidence is idempotent by evidence id", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will deploy the hotfix.", "m28", "2026-12-21T00:00:28Z"), "v28s"))
    const cid = ex.added[0]!
    const evidence = [{
      id: "ev8",
      commitmentId: cid,
      type: "pass" as const,
      ref: "deploy",
      detail: "Deployed",
      timestamp: "2026-12-21T01:00:00Z"
    }]
    ok(await doVerify({ evidence }, "v28t"))
    ok(await doVerify({ evidence }, "v28u"))
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    const c = file.commitments.find((x) => x.id === cid)!
    assert.equal(c.evidence.filter((e) => e.id === "ev8").length, 1)
  }))

test("summaries include id, evidence, reason and context", () =>
  withStore(async () => {
    const ex = ok(
      await doExtract(msg("user", "I will fix the auth module.", "m31", "2026-12-21T00:00:31Z", "auth-task"), "v31a")
    )
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "ev9",
          commitmentId: cid,
          type: "pass",
          ref: "commit-abc",
          detail: "Auth module fixed",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "v31b")
    )
    const summary = vr.accomplished.find((c) => c.id === cid)!
    assert.ok(summary.id)
    assert.ok(summary.evidence.length > 0)
    assert.ok(summary.reason.length > 0)
    assert.equal(summary.context, "auth-task")
  }))

test("replay safety: same execution id returns same result", () =>
  withStore(async () => {
    const payload = msg("user", "I must deploy the hotfix tonight.", "m32", "2026-12-21T00:00:32Z")
    const sharedEngine = extractEngine()
    const r1 = ok(
      await Effect.runPromiseExit(
        CommitmentExtract.execute(payload, { executionId: "e-replay" }).pipe(Effect.provide(sharedEngine))
      )
    )
    assert.ok(r1.added.length > 0, "first run should add")
    const r2 = ok(
      await Effect.runPromiseExit(
        CommitmentExtract.execute(payload, { executionId: "e-replay" }).pipe(Effect.provide(sharedEngine))
      )
    )
    assert.equal(r2.added.length, 0, "replay must not re-add")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments.length, 1, "file must have exactly 1 commitment after replay")
  }))

// --- Regression tests for critical failures ---

test("empty 'Cancel.' does not cancel everything", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will fix the parser.", "r1a", "2026-12-21T00:00:01Z", "ctx"), "r1a"))
    ok(await doExtract(msg("user", "I will update the docs.", "r1b", "2026-12-21T00:00:02Z", "ctx"), "r1b"))
    const r = ok(await doExtract(msg("user", "Cancel.", "r1c", "2026-12-21T00:00:03Z", "ctx"), "r1c"))
    assert.equal(r.cancelled.length, 0, "empty cancel target must not cancel anything")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments.filter((c) => c.status === "open").length, 2)
  }))

test("standalone quoted text is not extracted as commitment", () =>
  withStore(async () => {
    const r = ok(await doExtract(msg("user", "\"I will write the report.\"", "r2a", "2026-12-21T00:00:01Z"), "r2a"))
    assert.equal(r.added.length, 0, "standalone quoted speech must not extract")
  }))

test("codex_delegation wrapper is not extracted", () =>
  withStore(async () => {
    const text = "<codex_delegation>\nI will fix the bug.\n</codex_delegation>"
    const r = ok(await doExtract(msg("agent", text, "r3a", "2026-12-21T00:00:01Z"), "r3a"))
    assert.equal(r.added.length, 0, "codex_delegation wrapped text must not extract")
  }))

test("agent cannot cancel commitments", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will fix the parser.", "r4a", "2026-12-21T00:00:01Z", "ctx"), "r4a"))
    const r = ok(await doExtract(msg("agent", "Cancel fix the parser.", "r4b", "2026-12-21T00:00:02Z", "ctx"), "r4b"))
    assert.equal(r.cancelled.length, 0, "agent must never cancel")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments.filter((c) => c.status === "open").length, 1)
  }))

test("unscoped stop (no commitmentIds) does not mark anything uncertain", () =>
  withStore(async () => {
    ok(await doExtract(msg("agent", "I'll fix the linter.", "r5a", "2026-12-21T00:00:01Z"), "r5a"))
    ok(await doVerify({ evidence: [], agentRunSettled: "completed" }, "r5b"))
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments[0]!.status, "open", "unscoped stop must not affect status")
  }))

test("disputed commitment ignores new pass evidence", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will deploy staging.", "r6a", "2026-12-21T00:00:01Z"), "r6a"))
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "r6e1",
          commitmentId: cid,
          type: "dispute",
          ref: "review",
          detail: "Disputed",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "r6b")
    )
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "r6e2",
          commitmentId: cid,
          type: "pass",
          ref: "log",
          detail: "Deployed",
          timestamp: "2026-12-21T02:00:00Z"
        }]
      }, "r6c")
    )
    assert.ok(vr.disputed.some((c) => c.id === cid), "disputed must not auto-clear with pass")
  }))

test("cancelled commitment is not affected by new evidence", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will update the config.", "r7a", "2026-12-21T00:00:01Z", "ctx"), "r7a"))
    const file1 = loadFile(process.env["COMMITMENT_STORE"]!)
    const cid = file1.commitments[0]!.id
    ok(await doExtract(msg("user", "Cancel update the config.", "r7b", "2026-12-21T00:00:02Z", "ctx"), "r7b"))
    ok(
      await doVerify({
        evidence: [{
          id: "r7e1",
          commitmentId: cid,
          type: "pass",
          ref: "log",
          detail: "Done",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "r7c")
    )
    const file2 = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file2.commitments[0]!.status, "cancelled", "cancelled must stay cancelled")
  }))

test("partial evidence marks commitment uncertain", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("user", "I will migrate the database.", "r8a", "2026-12-21T00:00:01Z"), "r8a"))
    const cid = ex.added[0]!
    const vr = ok(
      await doVerify({
        evidence: [{
          id: "r8e1",
          commitmentId: cid,
          type: "partial",
          ref: "log",
          detail: "Half done",
          timestamp: "2026-12-21T01:00:00Z"
        }]
      }, "r8b")
    )
    assert.ok(vr.outstanding.some((c) => c.id === cid && c.effectiveStatus === "uncertain"))
  }))

test("processedMessages key includes context and role", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will fix the parser.", "same-id", "2026-12-21T00:00:01Z", "ctx-a"), "r9a"))
    const r = ok(
      await doExtract(msg("agent", "I'll fix the parser.", "same-id", "2026-12-21T00:00:02Z", "ctx-a"), "r9b")
    )
    assert.ok(r.added.length > 0, "same messageId different role should not be deduped")
  }))

test("newline-separated lines without punctuation are split", () =>
  withStore(async () => {
    const text = "I will fix the parser\nI will update the docs"
    const r = ok(await doExtract(msg("user", text, "r10a", "2026-12-21T00:00:01Z"), "r10a"))
    assert.equal(r.added.length, 2, "newline-separated lines must each be extracted")
  }))

test("'Cancel.' with period-only target does not cancel (canonicalized empty)", () =>
  withStore(async () => {
    ok(await doExtract(msg("user", "I will test the parser.", "cd1", "2026-12-21T00:00:01Z", "ctx"), "cd1"))
    const r = ok(await doExtract(msg("user", "Cancel.", "cd2", "2026-12-21T00:00:02Z", "ctx"), "cd2"))
    assert.equal(r.cancelled.length, 0, "period-only cancel target must not cancel")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments[0]!.status, "open")
  }))

test("same-line codex_delegation does not leak next line", () =>
  withStore(async () => {
    const text = "<codex_delegation>I will fix the bug.</codex_delegation>\nI will update the docs."
    const r = ok(await doExtract(msg("user", text, "cd3", "2026-12-21T00:00:01Z"), "cd3"))
    assert.equal(r.added.length, 1, "only non-delegated line extracts")
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.ok(file.commitments[0]!.text.includes("update the docs"))
  }))

test("two commitments stopped separately under same runId both uncertain", () =>
  withStore(async () => {
    const ex1 = ok(await doExtract(msg("agent", "I'll fix the linter.", "ts1", "2026-12-21T00:00:01Z"), "ts1"))
    const ex2 = ok(await doExtract(msg("agent", "I'll add logging.", "ts2", "2026-12-21T00:00:02Z"), "ts2"))
    const cid1 = ex1.added[0]!
    const cid2 = ex2.added[0]!
    ok(
      await doVerify({
        evidence: [],
        agentRunSettled: "completed",
        commitmentIds: [cid1, cid2],
        runId: "run-both"
      }, "ts3")
    )
    const file = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file.commitments.find((c) => c.id === cid1)!.status, "uncertain")
    assert.equal(file.commitments.find((c) => c.id === cid2)!.status, "uncertain")
  }))

test("onRunSettled rejects blank expectedRunId", () =>
  withStore(async () => {
    const launched: Array<VerifyRequest> = []
    onRunSettled(
      { kind: "control.run.completed", runId: "", sequence: 1, occurredAt: Date.now() },
      "",
      ["c-1"],
      [],
      (p) => launched.push(p)
    )
    assert.equal(launched.length, 0, "blank expectedRunId must be rejected")
  }))

// --- Synthetic smoke end-to-end ---

test("smoke: full lifecycle extract → verify → override", () =>
  withStore(async () => {
    ok(
      await doExtract(
        msg("user", "I will write the migration script.", "s1", "2026-12-21T10:00:00Z", "proj"),
        "smoke-1"
      )
    )
    ok(await doExtract(msg("agent", "I'll add the rollback handler.", "s2", "2026-12-21T10:01:00Z", "proj"), "smoke-2"))

    const file1 = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file1.commitments.length, 2)
    const userCid = file1.commitments.find((c) => c.owner === "user")!.id
    const agentCid = file1.commitments.find((c) => c.owner === "agent")!.id

    const vr1 = ok(
      await doVerify({
        evidence: [
          {
            id: "se1",
            commitmentId: userCid,
            type: "pass",
            ref: "pr-42",
            detail: "Migration script merged",
            timestamp: "2026-12-21T11:00:00Z"
          },
          {
            id: "se2",
            commitmentId: agentCid,
            type: "pass",
            ref: "pr-43",
            detail: "Rollback handler added",
            timestamp: "2026-12-21T11:01:00Z"
          }
        ],
        agentRunSettled: "completed",
        commitmentIds: [agentCid]
      }, "smoke-3")
    )

    assert.ok(vr1.accomplished.some((c) => c.id === userCid), "user commitment with pass = accomplished")
    assert.ok(vr1.disputed.some((c) => c.id === agentCid), "agent commitment on stop = disputed")

    const vr2 = ok(
      await doVerify({
        evidence: [],
        overrides: [{ commitmentId: agentCid, verdict: "accomplished", timestamp: "2026-12-21T12:00:00Z" }]
      }, "smoke-4")
    )

    assert.ok(vr2.accomplished.some((c) => c.id === agentCid), "override resolves disputed")
    assert.equal(vr2.outstanding.length, 0, "no outstanding after resolution")
  }))

// --- Adapter tests ---

test("ingestMessage adapter calls launch with correct payload", () =>
  withStore(async () => {
    const launched: Array<ExtractRequest> = []
    ingestMessage(
      {
        role: "user",
        text: "I will fix the parser.",
        messageId: "a1",
        timestamp: "2026-12-21T00:00:01Z",
        context: "ctx"
      },
      (p) => launched.push(p)
    )
    assert.equal(launched.length, 1)
    assert.equal(launched[0]!.message.role, "user")
    assert.equal(launched[0]!.message.text, "I will fix the parser.")
  }))

test("onRunSettled fires for all three terminal kinds", () =>
  withStore(async () => {
    const launched: Array<VerifyRequest> = []
    const ev = (kind: string) => ({ kind, runId: "run-1", sequence: 1, occurredAt: Date.now() })
    const evidence: VerifyRequest["evidence"] = [{
      id: "e1",
      commitmentId: "c-1",
      type: "pass",
      ref: "r",
      detail: "d",
      timestamp: "2026-12-21T00:00:00Z"
    }]
    onRunSettled(ev("control.run.completed"), "run-1", ["c-1"], evidence, (p) => launched.push(p))
    onRunSettled(ev("control.run.failed"), "run-1", ["c-1"], evidence, (p) => launched.push(p))
    onRunSettled(ev("control.run.cancelled"), "run-1", ["c-1"], evidence, (p) => launched.push(p))
    assert.equal(launched.length, 3)
    assert.equal(launched[0]!.agentRunSettled, "completed")
    assert.equal(launched[1]!.agentRunSettled, "failed")
    assert.equal(launched[2]!.agentRunSettled, "cancelled")
  }))

test("onRunSettled ignores nonterminal kind", () =>
  withStore(async () => {
    const launched: Array<VerifyRequest> = []
    onRunSettled(
      { kind: "control.run.started", runId: "run-1", sequence: 1, occurredAt: Date.now() },
      "run-1",
      ["c-1"],
      [],
      (p) => launched.push(p)
    )
    assert.equal(launched.length, 0)
  }))

test("onRunSettled ignores wrong runId", () =>
  withStore(async () => {
    const launched: Array<VerifyRequest> = []
    onRunSettled(
      { kind: "control.run.completed", runId: "run-other", sequence: 1, occurredAt: Date.now() },
      "run-expected",
      ["c-1"],
      [],
      (p) => launched.push(p)
    )
    assert.equal(launched.length, 0, "wrong runId must be ignored")
  }))

test("onRunSettled filters evidence to bound commitmentIds", () =>
  withStore(async () => {
    const launched: Array<VerifyRequest> = []
    const evidence: VerifyRequest["evidence"] = [
      { id: "e1", commitmentId: "c-1", type: "pass", ref: "r", detail: "d", timestamp: "2026-12-21T00:00:00Z" },
      { id: "e2", commitmentId: "c-unrelated", type: "pass", ref: "r", detail: "d", timestamp: "2026-12-21T00:00:00Z" }
    ]
    onRunSettled(
      { kind: "control.run.completed", runId: "run-1", sequence: 1, occurredAt: Date.now() },
      "run-1",
      ["c-1"],
      evidence,
      (p) => launched.push(p)
    )
    assert.equal(launched[0]!.evidence.length, 1, "unrelated evidence must be filtered out")
    assert.equal(launched[0]!.evidence[0]!.commitmentId, "c-1")
  }))

test("failed evidence + same runId replay does not turn open to uncertain", () =>
  withStore(async () => {
    const ex = ok(await doExtract(msg("agent", "I'll fix the config.", "fr1", "2026-12-21T00:00:01Z"), "fr1"))
    const cid = ex.added[0]!
    ok(
      await doVerify({
        evidence: [{
          id: "frev1",
          commitmentId: cid,
          type: "fail",
          ref: "ci",
          detail: "Failed",
          timestamp: "2026-12-21T01:00:00Z"
        }],
        agentRunSettled: "completed",
        commitmentIds: [cid],
        runId: "run-fail-1"
      }, "fr2")
    )
    const file1 = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file1.commitments[0]!.status, "open", "fail evidence keeps open")
    ok(
      await doVerify({
        evidence: [],
        agentRunSettled: "completed",
        commitmentIds: [cid],
        runId: "run-fail-1"
      }, "fr3")
    )
    const file2 = loadFile(process.env["COMMITMENT_STORE"]!)
    assert.equal(file2.commitments[0]!.status, "open", "replay of same runId must not change to uncertain")
  }))

test("capacity: throw on overflow instead of silent drop", () =>
  withStore(async () => {
    const { mkdirSync } = await import("node:fs")
    const { dirname } = await import("node:path")
    const storePath = process.env["COMMITMENT_STORE"]!
    mkdirSync(dirname(storePath), { recursive: true })
    const full = {
      version: 1,
      commitments: Array.from({ length: MAX_COMMITMENTS }, (_, i) => ({
        id: `c-full-${i}`,
        text: `task ${i}`,
        owner: "user",
        status: "open",
        context: "",
        source: `task ${i}`,
        messageId: `m-full-${i}`,
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
        supersededBy: null,
        cancelledReason: null,
        evidence: [],
        verificationHistory: [],
        userOverride: null
      })),
      processedMessages: []
    }
    writeFileSync(storePath, JSON.stringify(full))
    const exit = await doExtract(msg("user", "I will add one more thing.", "cap1", "2026-12-21T00:00:01Z"), "cap1")
    assert.ok(Exit.isFailure(exit), "must fail when store is full")
    assert.deepEqual(Fault.of(Cause.squash(exit.cause)), { class: "user", tag: "commitment/ExtractFailed" })
  }))

test("verification requests help for an unreadable store and leaves it intact", () =>
  withStore(async () => {
    const path = process.env["COMMITMENT_STORE"]!
    writeFileSync(path, "incomplete record")
    const exit = await doVerify({ evidence: [] }, "invalid-store")
    assert.ok(Exit.isFailure(exit))
    const fault = Fault.of(Cause.squash(exit.cause))
    assert.deepEqual(fault, { class: "user", tag: "commitment/VerifyFailed" })
    assert.equal(Fault.respond(fault, { attempt: 1, seatsLeft: 0, parksLeft: 1, replans: 0, veryHard: false }), "help")
    assert.equal(readFileSync(path, "utf8"), "incomplete record")
  }))
