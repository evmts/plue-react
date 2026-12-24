import { spawnSync } from "node:child_process"
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { expect, it } from "vitest"

const packagesDir = resolve(import.meta.dirname, "../../..")
const vitest = join(dirname(fileURLToPath(import.meta.resolve("vitest/package.json"))), "vitest.mjs")

const measure = (root: string, complete: boolean) => {
  const reports = join(root, complete ? "full" : "partial")
  const results = join(root, complete ? "full.json" : "partial.json")
  writeFileSync(
    join(root, "test/fixture.test.ts"),
    "import { expect, it } from \"vitest\"\n"
      + "import { value } from \"../src/covered\"\n"
      + "import { value as foreign } from \"../harness/src/foreign\"\n"
      + (complete ? "import { value as extra } from \"../src/uncovered\"\n" : "")
      + "it(\"executes local and nested source\", () => { expect(value()).toBe(42); expect(foreign()).toBe(42);"
      + (complete ? " expect(extra()).toBe(42)" : "")
      + " })\n"
  )
  const result = spawnSync(process.execPath, [
    vitest,
    "run",
    "--reporter=json",
    `--outputFile=${results}`,
    "--coverage.reporter=json-summary",
    `--coverage.reportsDirectory=${reports}`,
    "--maxWorkers=1"
  ], { cwd: root, encoding: "utf8", timeout: 60_000 })
  const output = result.stdout + result.stderr
  expect(result.error).toBeUndefined()
  // Setup failures can also produce exit 1 and a coverage report with zero hits.
  expect(JSON.parse(readFileSync(results, "utf8")), output).toMatchObject({ numPassedTests: 1, numFailedTests: 0 })
  expect(result.status, output).toBe(complete ? 0 : 1)
  if (!complete) expect(output).toContain("does not meet global threshold")

  const report = JSON.parse(readFileSync(join(reports, "coverage-summary.json"), "utf8")) as Record<
    string,
    { statements: { total: number; pct: number } }
  >
  expect(report.total?.statements.total, output).toBeGreaterThan(0)
  const files = Object.fromEntries(
    Object.entries(report).filter(([key]) => key !== "total").map(([key, entry]) => [
      relative(root, key).split(sep).join("/"),
      entry.statements.pct
    ])
  )
  expect(files).toEqual({ "src/covered.ts": 100, "src/uncovered.ts": complete ? 100 : 0 })
  if (complete) expect(report.total?.statements.pct).toBe(100)
  else expect(report.total?.statements.pct).toBeLessThan(100)
}

it.each(["smithers", "smithers/agent", "smithers/build", "smithers/flows"])(
  "%s measures source and fails an uncovered fixture beneath package-named checkout directories",
  (name) => {
    const checkout = realpathSync(mkdtempSync(join(tmpdir(), "coverage-anchor-")))
    const root = join(checkout, "review-harness/sec-gateway/sandbox/build-cli/package")
    try {
      mkdirSync(root, { recursive: true })
      symlinkSync(join(packagesDir, name, "node_modules"), join(root, "node_modules"), "dir")
      writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
      // The synthetic checkout needs the real coverage rules, including thresholds.
      // Loading repository setup here would require unrelated services and fixtures.
      copyFileSync(join(packagesDir, name, "vitest.config.ts"), join(root, "package-config.ts"))
      writeFileSync(
        join(root, "vitest.config.ts"),
        "import original from './package-config.ts'\nexport default { test: { coverage: original.test.coverage } }\n"
      )
      for (const file of ["src/covered.ts", "src/uncovered.ts", "harness/src/foreign.ts"]) {
        mkdirSync(dirname(join(root, file)), { recursive: true })
        writeFileSync(join(root, file), "export const value = () => 42\n")
      }
      mkdirSync(join(root, "test"))
      if (name === "smithers") {
        const sequencer = "test/support/cli-sequencer.ts"
        mkdirSync(dirname(join(root, sequencer)), { recursive: true })
        copyFileSync(join(packagesDir, name, sequencer), join(root, sequencer))
      }
      measure(root, false)
      measure(root, true)
    } finally {
      rmSync(checkout, { recursive: true, force: true })
    }
  },
  90_000
)
