/**
 * Seeded faults: breaks one thing at a time in a scratch copy and runs the
 * suite there. Every fault must turn the suite red, and the untouched copy
 * must stay green, or this command fails.
 *
 *     node test/faults.ts
 */
import { spawnSync } from "node:child_process"
import { cpSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { base } from "../src/original.ts"

const here = join(dirname(fileURLToPath(import.meta.url)), "..")
const faults: Array<{ readonly name: string; readonly file: string; readonly from: string; readonly to: string }> = [
  { name: "none (control)", file: "src/evidence.ts", from: "", to: "" },
  {
    name: "every statement that is found counts as current",
    file: "src/evidence.ts",
    from: "if (against.length === 0 && !elsewhere)",
    to: "if (true)"
  },
  {
    name: "a missing subject is reported current",
    file: "src/evidence.ts",
    from: `if (found === undefined) return { status: "gone", path }`,
    to: `if (found === undefined) return { status: "current", path }`
  },
  {
    name: "the lines around a statement are ignored",
    file: "src/evidence.ts",
    from: "const trail = trailLikeness(anchor.trail, trailOf(lines, from))",
    to: "const trail = 1"
  },
  {
    name: "a quote is accepted without reading the file",
    file: "src/evidence.ts",
    from: "if (source === undefined || found === undefined) {",
    to: "if (source === undefined) {"
  },
  {
    name: "a file is never read twice",
    file: "src/files.ts",
    from: "if (known?.version === now.version) return known.text",
    to: "if (known !== undefined) return known.text"
  },
  {
    name: "recall skips the evidence",
    file: "src/grounded.ts",
    from: "if (anchors === undefined) return",
    to: "if (true) return"
  }
]

let broken = 0
for (const { file, from, name, to } of faults) {
  const copy = join(mkdtempSync(join(tmpdir(), "grounded-fault-")), "experiment")
  cpSync(here, copy, { recursive: true })
  const source = readFileSync(join(copy, file), "utf8")
  if (from !== "" && source.split(from).length !== 2) throw new Error(`Fault "${name}" no longer matches ${file} once`)
  if (from !== "") writeFileSync(join(copy, file), source.replace(from, () => to))
  const run = spawnSync(process.execPath, ["--test", "--test-reporter=tap", "test/"], {
    cwd: copy,
    encoding: "utf8",
    env: { ...process.env, SMITHERS_BASE: base(), NODE_TEST_CONTEXT: undefined }
  })
  const failed = Number(/^# fail (\d+)$/m.exec(run.stdout)?.[1] ?? -1)
  const expected = from === "" ? failed === 0 : failed > 0
  if (!expected) broken++
  console.log(`${expected ? "ok  " : "MISS"} ${name}: ${failed} failing`)
}
process.exitCode = broken === 0 ? 0 : 1
