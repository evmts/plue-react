// Paired microbenchmark. Both arms must run a newly added test in the same
// source file. A fresh failing test after the green pairs catches stale passes.
import { readFileSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { createHash } from "node:crypto"
import assert from "node:assert/strict"
import { discover, plan } from "./plan.mjs"

const fixtures = {
  rust: ["itoa", "tests/test.rs", i => '#[test] fn probe_' + i + '() { assert!(' + (i > 0) + '); }'],
  go: ["go-cmp", "cmp/internal/diff/diff_test.go", i => 'func TestProbe' + i + '(t *testing.T) { if ' + i + ' == 0 { t.Fatal("probe") } }'],
  zig: ["zig-clap", "clap.zig", i => 'test "probe ' + i + '" { try std.testing.expect(' + (i > 0) + '); }'],
  python: ["click", "tests/test_arguments.py", i => 'def test_probe_' + i + '():\n    assert ' + i + ' > 0']
}
const base = process.cwd()
assert.equal(process.platform, "linux")
assert.equal(process.env.SMITHERS_DISPOSABLE, "1", "Use a disposable Linux runner without credentials")
process.env.PYTHONPATH = "src"
assert.equal(readFileSync(".smithers-benchmark", "utf8").trim(), "disposable")
const bazel = resolve(base, "../comparison")
const run = (cwd, [program, ...args], expected = 0) => {
  const r = spawnSync(program, args, { cwd, encoding: "utf8", timeout: 120000, maxBuffer: 16 * 1024 * 1024 })
  if (r.error || r.status !== expected) throw r.error ?? new Error(program + " exited " + r.status + "\n" + (r.stdout + r.stderr).slice(-1500))
  return r.stdout + "\n" + r.stderr
}
const time = fn => {
  const start = performance.now()
  fn()
  return +(performance.now() - start).toFixed(3)
}
for (const [language, [dir, file, probe]] of Object.entries(fixtures)) {
  if (process.argv[2] && process.argv[2] !== language) continue
  const root = resolve(base, dir)
  const target = language === "go" ? "//cmp/internal/diff:diff_test" : "//" + language + ":suite"
  const args = ["bazel", "--host_jvm_args=-Xmx600m", "test", "--jobs=3", target]
  const paths = [resolve(root, file), resolve(bazel, language === "go" ? "" : language, file)]
  const original = readFileSync(paths[0])
  assert.deepEqual(original, readFileSync(paths[1]))
  const files = JSON.parse(readFileSync(dir + ".json", "utf8"))
  const snapshot = () => new Map(files.map(p => [p, createHash("sha256").update(readFileSync(resolve(root, p))).digest("hex")]))
  const before = snapshot()
  const graph = discover(language, root, args => run(root, args), files)
  const rows = []
  const nonce = Date.now()
  try {
    for (const i of [7, 6, 5, 4, 3, 2, 1, 0]) {
      for (const path of paths) writeFileSync(path, Buffer.concat([original, Buffer.from("\n" + probe(i) + (language === "python" ? " #" : " //") + nonce + ".".repeat(i) + "\n")]))
      let nativeOutput
      let bazelOutput
      const nativeTest = () => {
        const { test } = plan(language, graph, before, snapshot())
        assert.deepEqual(test, {
          rust: ["cargo", "test", "--locked", "--test", "test"],
          go: ["go", "test", "github.com/google/go-cmp/cmp/internal/diff"],
          zig: ["zig", "test", "clap.zig"],
          python: ["pytest", "-v", file]
        }[language])
        nativeOutput = run(root, test, i ? 0 : language === "rust" ? 101 : 1)
      }
      const bazelTest = () => { bazelOutput = run(bazel, args, i ? 0 : 3) }
      const order = i % 2 ? [bazelTest, nativeTest] : [nativeTest, bazelTest]
      const times = Object.fromEntries(order.map(fn => [fn.name, time(fn)]))
      if (!i) assert.match(nativeOutput, /probe/i)
      assert.match(bazelOutput, i ? /1 test passes/ : /1 fails locally|1 fails to run|1 fails/)
      assert.doesNotMatch(bazelOutput, /\(cached\) PASSED/)
      if (!i || language === "python") {
        const log = resolve(bazel, "bazel-testlogs", target.slice(2).replace(":", "/"), "test.log")
        const report = readFileSync(log, "utf8")
        assert.match(report, /probe/i)
        if (language === "python") {
          assert(report.includes("::test_probe_" + i))
          assert(nativeOutput.includes("::test_probe_" + i))
        }
      }
      console.error(language, i, times)
      rows.push({ i, ...times })
    }
  } finally {
    for (const path of paths) writeFileSync(path, original)
  }
  console.log(JSON.stringify({ language, target, rows }))
}
