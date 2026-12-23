import { execFileSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { describe, it } from "vitest"

const packageRoot = fileURLToPath(new URL("../", import.meta.url))

describe("built artifacts", () => {
  it("resolves the relay's development subpath", () => {
    execFileSync(process.execPath, [
      "--input-type=module",
      "--eval",
      "import assert from \"node:assert/strict\"; assert.equal(import.meta.resolve(\"@smthrs/observability/OtlpRelay\"), new URL(\"./src/OtlpRelay.ts\", import.meta.url).href)"
    ], { cwd: packageRoot, timeout: 20_000 })
  })

  it(
    "loads every published wildcard module in ESM and CJS without splitting root identity",
    () => {
      // Smithers supplies the exact lib output under test. A direct Vitest run must build it first.
      if (process.env["SMITHERS_TEST_BUILT_PACKAGE"] !== "observability") {
        execFileSync(process.execPath, ["scripts/build.mjs"], { cwd: packageRoot })
      }
      const artifactRoot = mkdtempSync(join(packageRoot, ".artifacts-"))
      try {
        const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"))
        writeFileSync(
          join(artifactRoot, "package.json"),
          JSON.stringify({ name: manifest.name, type: manifest.type, exports: manifest.publishConfig.exports })
        )
        cpSync(join(packageRoot, "dist"), join(artifactRoot, "dist"), { recursive: true })
        const rootModules = Object.keys(manifest.publishConfig.exports)
          .filter((name) => ![".", "./package.json", "./index", "./BrowserOtel", "./NodeOtel"].includes(name))
          .map((name) => name.slice(2))
        for (const fixture of ["artifact-esm.mjs", "artifact-cjs.cjs"]) {
          cpSync(join(packageRoot, "test/fixtures", fixture), join(artifactRoot, fixture))
          execFileSync(process.execPath, [fixture, ...rootModules], { cwd: artifactRoot })
        }
      } finally {
        rmSync(artifactRoot, { recursive: true, force: true })
      }
    },
    180_000
  )
})
