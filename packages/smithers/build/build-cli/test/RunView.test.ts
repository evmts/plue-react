import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { withRunView } from "../src/internal/RunView.ts"
import { silent } from "../src/Reporter.ts"

it("projects dependencies and timings without retaining logs or diagnostic details", () => {
  const root = mkdtempSync(join(tmpdir(), "run-view-"))
  try {
    const path = join(root, "events")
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
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
