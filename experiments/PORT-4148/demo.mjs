// node demo.mjs: record a two-file project, then make three edits to code that every test imports.
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = mkdtempSync(join(tmpdir(), "behavior-demo-"))
const run = (...args) => spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env: { ...process.env, RECORD: "1" } })
const slug = (body) => `export const slug = (title: string): string => ${body}\n`
const before = slug('title.trim().toLowerCase().replace(/\\s+/g, "-")')
for (const d of ["src", "test"]) mkdirSync(join(root, d))
symlinkSync(dirname(dirname(createRequire(import.meta.url).resolve("vitest/package.json"))), join(root, "node_modules"))
writeFileSync(join(root, "package.json"), '{"type":"module"}')
writeFileSync(join(root, "vitest.config.mjs"), `import { behavior } from ${JSON.stringify(join(here, "plugin.mjs"))}\nexport default async () => ({ plugins: [await behavior()] })`)
writeFileSync(join(root, "src/slug.ts"), before)
for (const [name, title, want] of [["plain", "Hello World", "hello-world"], ["tabs", "a\\t b", "a-b"], ["trim", " x ", "x"]]) {
  writeFileSync(join(root, `test/${name}.test.ts`), `import { expect, test } from "vitest"\nimport { slug } from "../src/slug.ts"\ntest("${name}", () => expect(slug("${title}")).toBe("${want}"))\n`)
}
const recorded = run("node_modules/vitest/vitest.mjs", "run")
const indexed = run(join(here, "cli.mjs"), "index")
if (recorded.status || indexed.status) throw new Error(recorded.stdout + recorded.stderr + indexed.stdout + indexed.stderr)
process.stdout.write(indexed.stdout)
for (const [name, text] of [
  ["Rewrite without a regular expression", slug('title.split(/\\s/).filter(Boolean).join("-").toLowerCase()')],
  ["Forget that tabs are spaces", slug('title.trim().toLowerCase().replace(/ +/g, "-")')],
  ["Read the clock", slug('title.trim().toLowerCase().replace(/\\s+/g, "-") + (Date.now() ? "" : "!")')]
]) {
  writeFileSync(join(root, "src/slug.ts"), text)
  console.log("\n" + name)
  process.stdout.write(run(join(here, "cli.mjs"), "check").stdout)
}
