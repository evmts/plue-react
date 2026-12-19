import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { withRunView } from "../src/internal/RunView.ts"
import { silent } from "../src/Reporter.ts"

const withEventFile = (run: (path: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "run-view-"))
  try {
    run(join(root, "events"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

it("projects dependencies and timings without retaining logs or diagnostic details", () => {
  withEventFile((path) => {
    const base = silent({ write: () => {}, isTTY: false, columns: 80 })
    expect(withRunView(base, undefined)).toBe(base)
    const view = withRunView(base, path)
    expect(withRunView(base, path)).toBe(base)
    const label = "//:check"
    const targets = [{ label, target: "check", needs: ["//:compile"] }]
    view.begin({ verb: "ci", pattern: "//...", jobs: 1, targets })
    view.targetStarted(label)
    view.toolOutput(label, "stderr", "private log")
    view.targetFinished({
      label,
      target: "check",
      status: "ran",
      durationMs: 7.4,
      key: "private key",
      notStored: "private path"
    })
    view.close()
    const text = readFileSync(path, "utf8")
    expect(text).not.toContain("private")
    expect(text.trim().split("\n").map((line) => JSON.parse(line))).toMatchObject([
      { plan: [{ label, needs: ["//:compile"] }] },
      { label, status: "running" },
      { label, status: "ran", durationMs: 7, reason: "Result could not be stored" }
    ])
    if (process.platform !== "win32") expect(statSync(path).mode & 0o077).toBe(0)
  })
})

it("reports cancellation and cache decisions without exposing diagnostic values", () => {
  withEventFile((path) => {
    const base = silent({ write: () => {}, isTTY: false, columns: 80 })
    const view = withRunView(base, path)
    const row = { label: "//:check", target: "check", durationMs: 0.6, key: "private key" }
    view.begin({ verb: "ci", pattern: "//...", jobs: 1, targets: [row] })
    view.targetFinished({ ...row, status: "cancelled", error: "private cause" })
    view.targetFinished({ ...row, status: "ran", notReused: "private path" })
    view.targetFinished({ ...row, status: "skipped", blockedBy: "private dependency" })
    view.targetFinished({ ...row, status: "failed", error: "private log" })
    view.close()
    const at = expect.any(Number)
    const event = { at, label: row.label, durationMs: 1 }
    expect(readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))).toStrictEqual([
      { at, plan: [{ label: row.label }] },
      { ...event, status: "skipped", reason: "Cancelled" },
      { ...event, status: "ran", reason: "Recorded inputs changed" },
      { ...event, status: "skipped", reason: "Upstream check failed" },
      { ...event, status: "failed" }
    ])
  })
})

it.each(["oversized", "unserializable"])("stops at the last complete event for an %s plan", (fault) => {
  withEventFile((path) => {
    const base = silent({ write: () => {}, isTTY: false, columns: 80 })
    const lines: Array<string> = []
    const view = withRunView({ ...base, targetStarted: (label) => lines.push(label) }, path)
    view.targetStarted("//:before")
    const prefix = readFileSync(path, "utf8")
    expect(prefix.endsWith("\n")).toBe(true)
    expect(JSON.parse(prefix)).toMatchObject({ label: "//:before", status: "running" })
    // The limit counts UTF-8 bytes. A smaller character count can exceed 512 KiB.
    const needs = fault === "oversized" ? ["界".repeat(180_000)] : [1n]
    const targets = [{ label: "//:check", target: "check", needs }]
    view.begin({ verb: "ci", pattern: "//...", jobs: 1, targets })
    view.targetStarted("//:after")
    view.close()
    expect(readFileSync(path, "utf8")).toBe(prefix)
    expect(lines).toEqual(["//:before", "//:after"])
  })
})
