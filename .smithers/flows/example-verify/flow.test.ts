import assert from "node:assert/strict"
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { describe, test } from "node:test"
import type { Manifest, StoredEntry, VerifyOptions } from "./types.ts"
import { verifyExamples } from "./verify.ts"

const mkEnv = () => {
  const root = mkdtempSync(join(tmpdir(), "sv-"))
  const out = join(root, ".evidence")
  copyFileSync(new URL("./fixtures/api-server.mjs", import.meta.url), join(root, "api-server.mjs"))
  const manifest = (examples: Manifest["examples"]): string => {
    const p = join(root, "manifest.json")
    writeFileSync(p, JSON.stringify({ version: 1, examples }))
    return p
  }
  const opts = (mp: string, o?: Partial<VerifyOptions>): VerifyOptions => ({
    root,
    manifestPath: mp,
    outputDir: out,
    force: false,
    tick: false,
    only: undefined,
    ...o
  })
  return { root, out, manifest, opts, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const apiBase = {
  kind: "api" as const,
  id: "health-check",
  title: "Health",
  setup: "api-server.mjs",
  method: "GET" as const,
  path: "/health",
  status: { expected: 200, operator: "eq" as const },
  redact: [{ type: "header" as const, name: "x-request-id" }],
  policy: {}
}

describe("verifyExamples", () => {
  test("captures API, redacts x-request-id, reuses on second run", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([apiBase])
      const r1 = await verifyExamples(e.opts(mp))
      assert.equal(r1.length, 1)
      const c = r1[0]!
      assert.equal(c.status, "captured")
      assert.ok("drift" in c)
      const resp = JSON.parse(readFileSync(join(e.out, "health-check", "response.json"), "utf8")) as Record<
        string,
        unknown
      >
      const headers = resp["headers"] as Record<string, unknown>
      assert.equal(headers["x-request-id"], "[REDACTED]")
      const r2 = await verifyExamples(e.opts(mp))
      assert.equal(r2[0]!.status, "reused")
      assert.ok("drift" in r2[0]!)
    } finally {
      e.cleanup()
    }
  })

  test("tick skips manual, captures interval when due", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([
        { ...apiBase, id: "manual-ex", policy: { manual: true } },
        { ...apiBase, id: "interval-ex", policy: { everyMs: 1000 } }
      ])
      await verifyExamples(e.opts(mp, { force: true }))
      const sp = join(e.out, "state.json")
      const state = JSON.parse(readFileSync(sp, "utf8")) as Record<string, StoredEntry>
      state["interval-ex"]!.capturedAt = new Date(Date.now() - 5000).toISOString()
      writeFileSync(sp, JSON.stringify(state))
      const r = await verifyExamples(e.opts(mp, { tick: true }))
      const manual = r.find((x) => x.id === "manual-ex")!
      const interval = r.find((x) => x.id === "interval-ex")!
      assert.equal(manual.status, "skipped")
      assert.equal(interval.status, "captured")
    } finally {
      e.cleanup()
    }
  })

  test("force targeted preserves unaffected entries", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([apiBase, { ...apiBase, id: "other-api" }])
      await verifyExamples(e.opts(mp, { force: true }))
      const st1 = JSON.parse(readFileSync(join(e.out, "state.json"), "utf8")) as Record<string, StoredEntry>
      const otherBefore = st1["other-api"]!
      const r2 = await verifyExamples(e.opts(mp, { force: true, only: ["health-check"] }))
      assert.equal(r2.length, 1)
      assert.equal(r2[0]!.id, "health-check")
      assert.equal(r2[0]!.status, "captured")
      assert.ok(!r2.find((x) => x.id === "other-api"))
      const st2 = JSON.parse(readFileSync(join(e.out, "state.json"), "utf8")) as Record<string, StoredEntry>
      assert.equal(st2["other-api"]!.capturedAt, otherBefore.capturedAt)
      assert.equal(st2["other-api"]!.artifactDigest, otherBefore.artifactDigest)
    } finally {
      e.cleanup()
    }
  })

  test("changePaths triggers recapture", async () => {
    const e = mkEnv()
    try {
      writeFileSync(join(e.root, "config.txt"), "v1")
      const mp = e.manifest([{ ...apiBase, policy: { changePaths: ["config.txt"] } }])
      assert.equal((await verifyExamples(e.opts(mp)))[0]!.status, "captured")
      assert.equal((await verifyExamples(e.opts(mp)))[0]!.status, "reused")
      writeFileSync(join(e.root, "config.txt"), "v2")
      assert.equal((await verifyExamples(e.opts(mp)))[0]!.status, "captured")
    } finally {
      e.cleanup()
    }
  })

  test("corrupted output triggers recapture", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([apiBase])
      await verifyExamples(e.opts(mp))
      writeFileSync(join(e.out, "health-check", "response.json"), "CORRUPT")
      assert.equal((await verifyExamples(e.opts(mp)))[0]!.status, "captured")
    } finally {
      e.cleanup()
    }
  })

  test("responseSchema mismatch fails", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([{ ...apiBase, responseSchema: JSON.stringify({ status: "number" }) }])
      const r = await verifyExamples(e.opts(mp))
      assert.equal(r[0]!.status, "failed")
      assert.ok("error" in r[0]! && String(r[0]!.error).includes("Schema:"))
    } finally {
      e.cleanup()
    }
  })

  test("docs drift on reused and recovery", async () => {
    const e = mkEnv()
    try {
      writeFileSync(join(e.root, "doc.md"), "The health endpoint returns ok")
      const mp = e.manifest([{ ...apiBase, docPaths: ["doc.md"], docAssertions: ["ok"] }])
      const r1 = await verifyExamples(e.opts(mp))
      assert.equal(r1[0]!.status, "captured")
      assert.ok("drift" in r1[0]! && r1[0]!.drift.length === 0)
      writeFileSync(join(e.root, "doc.md"), "Nothing relevant here")
      const r2 = await verifyExamples(e.opts(mp))
      assert.equal(r2[0]!.status, "reused")
      assert.ok("drift" in r2[0]! && r2[0]!.drift.length > 0)
      writeFileSync(join(e.root, "doc.md"), "The health endpoint returns ok")
      const r3 = await verifyExamples(e.opts(mp))
      assert.ok("drift" in r3[0]! && r3[0]!.drift.length === 0)
    } finally {
      e.cleanup()
    }
  })

  test("unknown id in only returns failed", async () => {
    const e = mkEnv()
    try {
      const mp = e.manifest([apiBase])
      await assert.rejects(
        () => verifyExamples(e.opts(mp, { only: ["nonexistent"] })),
        (err: Error) => {
          assert.match(err.message, /Unknown id: nonexistent/)
          return true
        }
      )
    } finally {
      e.cleanup()
    }
  })

  test("missing VHS blocks terminal example", async () => {
    const e = mkEnv()
    const savedPath = process.env["PATH"]
    try {
      writeFileSync(join(e.root, "demo.tape"), "")
      const mp = e.manifest([{
        kind: "terminal" as const,
        id: "term-demo",
        title: "Demo",
        tape: "demo.tape",
        policy: {}
      }])
      process.env["PATH"] = ""
      const r = await verifyExamples(e.opts(mp))
      assert.equal(r[0]!.status, "blocked")
      assert.ok("reason" in r[0]!)
    } finally {
      process.env["PATH"] = savedPath
      e.cleanup()
    }
  })
})
