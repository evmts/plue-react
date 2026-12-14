import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { pnpmTool } from "../../src/replay/Jail.ts"
import { temporary } from "../native/repo.ts"

it("only shares a standalone pnpm package selected first on the caller's search path", () => {
  const root = temporary("tool")
  try {
    const bin = join(root, "node_modules/pnpm/bin")
    mkdirSync(bin, { recursive: true })
    const entry = join(bin, "pnpm.mjs")
    writeFileSync(entry, "")
    symlinkSync(entry, join(root, "pnpm"))
    expect(pnpmTool(undefined)).toBeUndefined()
    expect(pnpmTool(".:relative")).toBeUndefined()
    expect(pnpmTool(root + "/missing:" + root)).toBe(realpathSync(entry))
    writeFileSync(join(bin, "pnpm"), "")
    expect(pnpmTool(bin + ":" + root)).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
