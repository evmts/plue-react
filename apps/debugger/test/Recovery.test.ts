import { execFileSync } from "node:child_process"
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

it.each(["before", "interrupt"])("lists the newest admitted run across a crash (%s)", (phase) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "smithers-debugger-retry-"))
  const fixture = fileURLToPath(new URL("./retryProcess.ts", import.meta.url))
  const run = (phase: string) => execFileSync(process.execPath, [
    "--import", "vibelang/register", fixture, dataDir, phase
  ], { encoding: "utf8" })
  try {
    const { parent, retry } = JSON.parse(run(phase))
    expect(retry).toEqual(expect.any(String))
    const { records, runs, first } = JSON.parse(run("recover"))
    expect(first.runs.map((r: { runId: string }) => r.runId)).toEqual([phase === "before" ? parent : retry])
    if (phase === "before") {
      expect(runs).toEqual([parent])
      return
    }
    expect(records).toMatchObject([{ runId: retry, retryOf: parent, scriptId: "audit", revision: 1 }])
    expect(runs).toEqual([parent, retry].sort())
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
