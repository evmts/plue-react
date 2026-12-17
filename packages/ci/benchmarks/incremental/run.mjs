// Run in a disposable, prepared Linux tree. Each mutation is reverted before
// the next scenario. The native arm always runs every command, including on red.
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync, lstatSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import { commands, discover, plan } from "./plan.mjs"

const cases = {
  rust: ["itoa", "tests/test.rs", "src/lib.rs", '#[test]\nfn regression_probe() { panic!("probe"); }'],
  go: ["go-cmp", "cmp/internal/diff/diff_test.go", "cmp/internal/diff/diff.go",
    'func TestRegressionProbe(t *testing.T) { t.Fatal("probe") }'],
  zig: ["zig-clap", "example/simple.zig", "clap.zig", 'comptime {\n    @compileError("probe");\n}'],
  python: ["click", "tests/test_arguments.py", "src/click/core.py", 'def test_regression_probe():\n    raise AssertionError("probe")']
}
const sharedFault = {
  rust: 'compile_error!("probe");',
  go: 'var _ = probeUndefined',
  zig: cases.zig[3],
  python: 'raise RuntimeError("probe")'
}
const nonce = Date.now()
const digest = data => createHash("sha256").update(data).digest("hex")
function exec(args) {
  const { status, error, stdout, stderr, signal } = spawnSync(args[0], args.slice(1),
    { encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: 120000 })
  if (error || signal || status === null) throw error ?? new Error("Terminated: " + args.join(" "))
  return { status, output: stdout + "\n" + stderr }
}
function check(args) {
  const result = exec(args)
  if (result.status) throw new Error(args.join(" ") + "\n" + result.output.slice(-1200))
  return result.output
}
function run(actions) {
  const status = {}
  for (const [kind, args] of Object.entries(actions)) {
    const r = exec(args)
    status[kind] = r.status
    if (r.status && !r.output.includes("probe")) throw new Error(args.join(" ") + "\n" + r.output.slice(-1200))
  }
  return status
}
const measure = operation => {
  const start = performance.now()
  const result = operation()
  return { ms: +(performance.now() - start).toFixed(3), result }
}
const root = process.cwd()
assert.equal(process.platform, "linux")
assert.equal(process.env.SMITHERS_DISPOSABLE, "1", "Use a disposable Linux runner without credentials")
process.env.PYTHONPATH = "src"
assert.equal(readFileSync(".smithers-benchmark", "utf8").trim(), "disposable")
const repeats = Number(process.argv[2] ?? 3)
assert(Number.isInteger(repeats) && repeats > 0 && repeats % 3 === 0)
for (const [language, [directory, leaf, shared, fault]] of Object.entries(cases)) {
  if (process.argv[3] && process.argv[3] !== language) continue
  process.chdir(resolve(root, directory))
  const files = JSON.parse(readFileSync("../" + directory + ".json", "utf8"))
  assert(files.includes(leaf) && files.includes(shared) && files.includes("README.md"))
  const snapshot = () => new Map(files.map(path => [path, digest(readFileSync(path))]))
  const before = snapshot()
  const full = commands[language]
  const green = { build: 0, test: 0, lint: 0 }
  const variants = ["native", "coarse", "fine"]
  function selectCache(arm) {
    const cache = resolve(root, "caches", arm)
    process.env.CARGO_TARGET_DIR = cache + "/target"
    process.env.GOCACHE = cache + "/go"
    process.env.ZIG_LOCAL_CACHE_DIR = cache + "/zig"
    process.env.PYTHONPYCACHEPREFIX = cache + "/bytecode"
    process.env.PYTEST_ADDOPTS = "-o cache_dir=" + cache + "/pytest"
    if (language === "python") full.build = [...full.build.slice(0, -1), "../caches/" + arm + "/wheels"]
    process.env.RUFF_CACHE_DIR = cache + "/ruff"
  }
  const warmup = measure(() => {
    for (const arm of variants) {
      selectCache(arm)
      assert.deepEqual(run(full), green)
    }
  })
  const discovery = measure(() => discover(language, process.cwd(), check, files))
  const graph = discovery.result
  assert(graph.length > 0)
  const rows = []
  for (const [kind, file] of [["leaf", leaf], ["docs", "README.md"], ["shared", shared], ["failure", leaf], ["sharedFailure", shared]]) {
    const original = readFileSync(file)
    assert(lstatSync(file).isFile())
    try {
      const red = kind === "failure" || kind === "sharedFailure"
      for (let i = 0; i < (red ? 1 : repeats); i++) {
        const comment = language === "python" ? "#" : "//"
        const extra = red ? (kind === "failure" ? fault : sharedFault[language])
          : comment + " validation edit " + nonce + ".".repeat(i)
        writeFileSync(file, Buffer.concat([original, Buffer.from("\n" + extra + "\n")]))
        const arms = {}
        const rotation = i % variants.length
        const order = [...variants.slice(rotation), ...variants.slice(0, rotation)]
        for (const arm of order) {
          selectCache(arm)
          const { ms, result } = measure(() => {
            const actions = arm === "native" ? full : plan(language, graph, before, snapshot(), arm === "coarse")
            const executed = run(actions)
            const reused = Object.keys(green).filter(action => !(action in executed))
            // Only the warmup of the unchanged base supplies a prior verdict.
            return { actions, executed, reused, verdict: { ...green, ...executed } }
          })
          arms[arm] = { ms, ...result }
        }
        const expected = arms.native.verdict
        if (kind === "failure") {
          const failed = language === "zig" ? "build" : "test"
          assert.notEqual(expected[failed], 0)
          assert.deepEqual({ ...expected, [failed]: 0 }, green)
        } else if (kind === "sharedFailure") assert.notEqual(expected.test, 0)
        else assert.deepEqual(expected, green)
        for (const arm of ["coarse", "fine"]) assert.deepEqual(arms[arm].verdict, expected, language + " " + kind)
        rows.push({ kind, file, order, arms })
        console.error(language, kind, i, ...["native", "coarse", "fine"].map(a => arms[a].ms))
      }
    } finally { writeFileSync(file, original) }
  }
  assert.deepEqual(snapshot(), before)
  console.log(JSON.stringify({ language, directory, discoveryMs: discovery.ms, warmupMs: warmup.ms, rows }))
}
