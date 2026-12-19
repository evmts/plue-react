import { mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { packageManagerTool } from "../../src/replay/Jail.ts"
import { temporary } from "../native/repo.ts"

it("only shares a standalone package manager selected first on the caller's search path", () => {
  const root = temporary("tool")
  try {
    const bin = join(root, "node_modules/pnpm/bin")
    mkdirSync(bin, { recursive: true })
    const entry = join(bin, "pnpm.mjs")
    writeFileSync(entry, "")
    symlinkSync(entry, join(root, "pnpm"))
    const npm = join(root, "node_modules/npm/bin/npm-cli.js")
    mkdirSync(join(root, "node_modules/npm/bin"), { recursive: true })
    writeFileSync(npm, "")
    symlinkSync(npm, join(root, "npm"))
    expect(packageManagerTool(root, "npm")).toBe(realpathSync(npm))
    expect(packageManagerTool(undefined, "pnpm")).toBeUndefined()
    expect(packageManagerTool(".:relative", "pnpm")).toBeUndefined()
    expect(packageManagerTool(root + "/missing:" + root, "pnpm")).toBe(realpathSync(entry))
    writeFileSync(join(bin, "pnpm"), "")
    expect(packageManagerTool(bin + ":" + root, "pnpm")).toBeUndefined()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
