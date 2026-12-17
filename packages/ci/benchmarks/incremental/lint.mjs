// Negative controls for lint, independent of test status. Require the actual
// diagnostic in both logs. A failing tool invocation is not a lint finding.
import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { lstatSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { commands, discover, plan } from "./plan.mjs"

const probes = {
  rust: ["itoa", "src/lib.rs", "#[deny(clippy::eq_op)]\nfn probe(x: u8) -> bool { x == x }", /equal expressions/],
  go: ["go-cmp", "cmp/internal/diff/diff_test.go", 'func TestVetProbe(t *testing.T) { t.Logf("%d", "probe") }', /wrong type string/],
  zig: ["zig-clap", "example/simple.zig", "const probe=1;", /example\/simple.zig/],
  python: ["click", "tests/test_arguments.py", "def test_lint_probe():\n    unused_probe = 1", /F841/]
}
assert.equal(process.platform, "linux")
assert.equal(process.env.SMITHERS_DISPOSABLE, "1", "Use a disposable Linux runner without credentials")
process.env.PYTHONPATH = "src"
assert.equal(readFileSync(".smithers-benchmark", "utf8").trim(), "disposable")
for (const [language, [dir, file, probe, diagnostic]] of Object.entries(probes)) {
  const cwd = resolve(dir)
  const path = resolve(cwd, file)
  const files = JSON.parse(readFileSync(dir + ".json", "utf8"))
  assert(files.includes(file) && lstatSync(path).isFile())
  const graph = discover(language, cwd, ([tool, ...args]) => {
    const r = spawnSync(tool, args, { cwd, encoding: "utf8", timeout: 120000, maxBuffer: 32 * 1024 * 1024 })
    if (r.error) throw r.error
    assert.equal(r.status, 0, r.stderr)
    return r.stdout + "\n" + r.stderr
  }, files)
  assert(graph.length > 0)
  const original = readFileSync(path)
  const before = new Map(files.map(f => [f, "original"]))
  const after = new Map(before).set(file, "mutated")
  const full = commands[language].lint
  const selected = plan(language, graph, before, after).lint
  const run = ([tool, ...args], expectClean) => {
    const r = spawnSync(tool, args, { cwd, encoding: "utf8", timeout: 120000 })
    if (r.error) throw r.error
    if (expectClean) assert.equal(r.status, 0)
    else {
      assert(r.status > 0)
      assert.match(r.stdout + r.stderr, diagnostic)
    }
    return r.status
  }
  run(full, true)
  try {
    writeFileSync(path, Buffer.concat([original, Buffer.from("\n" + probe + "\n")]))
    const status = run(full, false)
    assert.equal(run(selected, false), status)
    console.log(JSON.stringify({ language, file, full, selected, diagnostic: diagnostic.source, status }))
  } finally {
    writeFileSync(path, original)
  }
}
