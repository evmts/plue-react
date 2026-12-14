import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { fingerprint } from "../../src/live/Platform.ts"
import { monitor } from "./Boundary.vibe"

it(
  "reports the first failed target before a dependent observer releases the process, without forwarding raw output",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "progress-"))
    try {
      const script = `
      const fs = require('node:fs')
      process.stdout.write('noise'.repeat(10000) + '\\n')
      process.stderr.write('//pkg:test  fai')
      setTimeout(() => process.stderr.write('led  0.2s  private failure body\\n//:later  failed  2ms\\n'), 50)
      const until = Date.now() + 5000
      setInterval(() => {
        if (fs.existsSync('seen')) process.exit(1)
        if (Date.now() > until) process.exit(3)
      }, 10)
    `
      const labels: Array<string> = []
      const code = await monitor(process.execPath, ["-e", script], root, {}, (label) => {
        labels.push(label)
        writeFileSync(join(root, "seen"), "")
      })
      expect(code).toBe(1)
      expect(labels).toEqual(["//pkg:test"])
      expect(existsSync(join(root, "seen"))).toBe(true)
      await expect(monitor(process.execPath, ["-e", "process.exit(3)"], root, {}, () => {})).rejects.toThrow(/stopped/)
      await expect(monitor(join(root, "missing"), [], root, {}, () => {})).rejects.toThrow()
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  },
  15000
)

it("detects edits even when the Git status and byte length stay identical", async () => {
  const root = mkdtempSync(join(tmpdir(), "live-"))
  try {
    const name = process.platform === "win32" ? "two words" : "two words\nname"
    const status = " M " + name + "\0 D deleted\0?? new\0"
    writeFileSync(join(root, name), "one")
    writeFileSync(join(root, "new"), "a")
    const first = await fingerprint(root, status)
    expect(await fingerprint(root, status)).toBe(first)
    writeFileSync(join(root, name), "two")
    expect(await fingerprint(root, status)).not.toBe(first)
    writeFileSync(join(root, name), "one")
    writeFileSync(join(root, "new"), "b")
    expect(await fingerprint(root, status)).not.toBe(first)
    if (process.platform !== "win32") {
      symlinkSync("missing", join(root, "deleted"))
      expect(await fingerprint(root, status)).not.toBe(first)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
