// Small parent-to-commit check. Each pin modifies one existing file.
// Stage into an empty directory, then execute in a disposable Linux runner.
import { strict as assert } from "node:assert"
import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { createHash } from "node:crypto"
import { commands, discover, plan } from "./plan.mjs"

const cases = {
  rust: ["dtolnay/itoa", "0d8a4899bf99e559fdf7017d3b9ad22fdbcab70d", "src/lib.rs"],
  go: ["google/go-cmp", "34c9473539b8d7c62273a8f4acb27c0c32295330", "cmp/compare_test.go"],
  zig: ["Hejsil/zig-clap", "5289e0753cd274d65344bef1c114284c633536ea", "build.zig.zon"],
  python: ["pallets/click", "398f9154317f6c54bf98fe3359672ad5cb851585", "tests/test_deprecations.py"]
}
const base = process.cwd()
const lock = resolve(base, "examples/itoa/Cargo.lock")
if (process.argv[2] === "stage") {
  mkdirSync("history")
  for (const [language, [repo, sha, file]] of Object.entries(cases)) {
    const cwd = resolve("examples", repo.split("/")[1])
    const git = (...args) => execFileSync("git", args, { cwd, maxBuffer: 32 * 1024 * 1024 })
    git("fetch", "-q", "--depth=2", "https://github.com/" + repo + ".git", sha)
    const parent = git("rev-parse", sha + "^1").toString().trim()
    assert.equal(git("diff", "--name-status", parent, sha).toString().trim(), "M\t" + file)
    const root = resolve("history", language)
    mkdirSync(root)
    execFileSync("tar", ["-xf", "-"], { cwd: root, input: git("archive", parent) })
    const files = git("ls-tree", "-rz", "--name-only", parent).toString().split("\0").filter(Boolean)
    writeFileSync(root + ".json", JSON.stringify({ parent, files }))
    writeFileSync(root + ".next", git("show", sha + ":" + file))
    if (language === "rust") {
      const manifest = readFileSync(lock, "utf8").replace('version = "1.0.19"\ndependencies', 'version = "1.0.17"\ndependencies')
      writeFileSync(resolve(root, "Cargo.lock"), manifest)
    }
  }
  writeFileSync("history/.smithers-benchmark", "disposable\n")
} else {
  assert.equal(process.platform, "linux")
  assert.equal(process.env.SMITHERS_DISPOSABLE, "1")
  assert.equal(readFileSync(".smithers-benchmark", "utf8").trim(), "disposable")
  process.env.PYTHONPATH = "src"
  for (const [language, [repo, sha, file]] of Object.entries(cases)) {
    if (process.argv[2] && process.argv[2] !== language) continue
    const cwd = resolve(base, language)
    const { files, parent } = JSON.parse(readFileSync(cwd + ".json", "utf8"))
    const snapshot = () => new Map(files.map(f => [f, createHash("sha256").update(readFileSync(resolve(cwd, f))).digest("hex")]))
    function run([tool, ...args]) {
      const r = spawnSync(tool, args, { cwd, timeout: 180000, encoding: "utf8", maxBuffer: 32 * 1024 * 1024 })
      if (r.error) throw r.error
      if (r.status !== 0) throw new Error(tool + " failed\n" + (r.stdout + r.stderr).slice(-1400))
      return r.stdout + "\n" + r.stderr
    }
    const before = snapshot()
    const full = commands[language]
    const arms = ["native", "fine"]
    const select = arm => {
      const cache = resolve(base, "../examples/caches", arm)
      process.env.CARGO_TARGET_DIR = cache + "/target"
      process.env.GOCACHE = cache + "/go"
      process.env.ZIG_LOCAL_CACHE_DIR = cache + "/history-zig"
      process.env.PYTHONPYCACHEPREFIX = cache + "/bytecode"
      process.env.PYTEST_ADDOPTS = "-o cache_dir=" + cache + "/history-pytest"
      process.env.RUFF_CACHE_DIR = cache + "/ruff"
      if (language === "python") full.build = [...full.build.slice(0, -1), "../" + arm + "-wheels"]
    }
    for (const arm of arms) {
      select(arm)
      Object.values(full).forEach(run)
    }
    const graph = discover(language, cwd, run, files)
    const path = resolve(cwd, file)
    const original = readFileSync(path)
    const measurements = {}
    try {
      writeFileSync(path, readFileSync(cwd + ".next"))
      for (const arm of arms) {
        select(arm)
        const start = performance.now()
        const actions = arm === "native" ? full : plan(language, graph, before, snapshot())
        Object.values(actions).forEach(run)
        measurements[arm] = { actions: { ...actions }, ms: +(performance.now() - start).toFixed(3) }
      }
    } finally { writeFileSync(path, original) }
    assert.deepEqual(before, snapshot())
    console.log(JSON.stringify({ language, repo, sha, parent, file, measurements }))
  }
}
