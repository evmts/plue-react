// Use disposable clones. No pushes, workflow dispatch, release commands or credentials.
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"

const base = "2b3ab5db2991aff5047ebde455620db565223b6f"
const source = resolve(process.argv[2] ?? ".")
const setup = fileURLToPath(new URL("setup.mjs", import.meta.url))
const run = (cwd, bin, ...args) => execFileSync(bin, args, {
  cwd, maxBuffer: 32 * 1024 * 1024, encoding: "utf8", env: { ...process.env, TURBO_TELEMETRY_DISABLED: "1" }
}).trim()
const git = (cwd, ...args) => run(cwd, "git", ...args)
const bun = (cwd, ...args) => run(cwd, "bun", ...args)
const read = (cwd, path) => readFileSync(join(cwd, path), "utf8")
const temp = mkdtempSync(join(tmpdir(), "smithers-tinycloud-"))
const clone = name => {
  const dir = join(temp, name)
  git(temp, "clone", "-q", "--no-local", "--no-checkout", source, dir)
  git(dir, "remote", "set-url", "origin", "https://github.com/TinyCloudLabs/js-sdk.git")
  git(dir, "checkout", "-q", "--detach", base)
  return dir
}

function plan(dir, script) {
  return JSON.parse(bun(dir, "run", script, "--plan", "--format", "json"))
}

function compare(original, next, script, task, ...filters) {
  const { tasks } = JSON.parse(bun(original, "run", "turbo", task, ...filters, "--dry=json"))
  const labels = new Map(tasks.map(t => [t.taskId, "//.smithers:" + t.task.replaceAll(":", "_") + "_" + t.directory.replaceAll("/", "_")]))
  const targets = plan(next, script).targets
  assert.equal(targets.length, tasks.length + Number(filters.length === 0), script)
  for (const t of tasks) {
    const target = targets.find(n => n.label === labels.get(t.taskId))
    assert.ok(target, t.taskId)
    assert.deepEqual(target.dependencies.sort(), t.dependencies.map(id => labels.get(id)).sort(), t.taskId)
    if (t.command === "<NONEXISTENT>") assert.ok(!target.argv.includes("--cwd"))
    else {
      assert.deepEqual(target.argv.slice(-4), ["run", "--cwd", t.directory, t.task])
      assert.equal(JSON.parse(read(next, t.directory + "/package.json")).scripts[t.task], t.command)
    }
  }
  console.log(script, tasks.length, "matching package tasks including prerequisites")
}

function actions(original, next) {
  for (const file of ["workspace", "web-sdk-tests", "changesets", "courier-stable-stage"]) {
    const path = ".github/workflows/" + file + ".yml"
    const a = parse(read(original, path)), b = parse(read(next, path))
    for (const key of ["on", "permissions", "concurrency"]) assert.deepEqual(b[key], a[key])
    assert.deepEqual(Object.keys(b.jobs), Object.keys(a.jobs))
    for (const [name, job] of Object.entries(a.jobs)) {
      const { steps, ...settings } = job
      const { steps: after, ...updated } = b.jobs[name]
      assert.deepEqual(updated, settings)
      if (file === "workspace" || file === "web-sdk-tests") {
        assert.ok(after.some(step => step.uses === "./.github/actions/setup-smithers"))
        for (const cmd of file === "workspace"
          ? ["bun run check:workspace", "bun run smoke:cli-node20"]
          : ["bun run build:web", "bun run test:web --no-cache", "check-package-exports-exist", "test:e2e"]) {
          assert.ok(after.some(step => step.run?.includes(cmd)), cmd)
        }
      }
    }
  }
}

try {
  assert.equal(bun(source, "--version"), "1.4.5")
  const original = clone("original"), next = clone("next")
  const generate = dir => {
    run(dir, process.execPath, setup)
    git(dir, "add", "-A")
    return git(dir, "write-tree")
  }
  const tree = generate(next)
  assert.equal(generate(next), tree, "second setup changed files")
  assert.equal(generate(clone("repeat")), tree, "independent generation differed")
  console.log("Generated tree", tree)
  if (process.argv[3]) assert.equal(tree, git(source, "rev-parse", process.argv[3] + "^{tree}"), "review branch differs")
  const pkg = JSON.parse(read(next, "package.json"))
  assert.ok(!pkg.scripts.smithers && pkg.scripts.all.endsWith("/smithers-build"))
  assert.doesNotMatch(JSON.stringify(pkg) + read(next,"bun.lock") + read(next,".smithers/bun.lock"), /turbo|codeload\.github\.com/)
  assert.match(read(next,".smithers/README.md"), /cheat sheet/i)
  actions(original, next)
  bun(original, "install", "--ignore-scripts", "--frozen-lockfile")
  bun(next, "install", "--ignore-scripts", "--frozen-lockfile")
  bun(next, "install", "--cwd", ".smithers", "--ignore-scripts", "--frozen-lockfile")
  for (const task of ["build", "lint", "test", "dev", "doc"]) compare(original, next, task, task)
  const combined = plan(next, "check:workspace")
  assert.deepEqual(combined.roots.sort(), ["//.smithers:build", "//.smithers:lint"])
  assert.equal(combined.targets.filter(t => t.argv?.at(-1) === "build").length, 19)
  assert.equal(combined.targets.filter(t => t.argv?.at(-1) === "lint").length, 1)
  assert.equal(new Set(combined.targets.map(t => t.label)).size, combined.targets.length)
  compare(original, next, "docs:generate-api", "doc:documenter")
  compare(original, next, "build:web", "build", "--filter=@tinycloud/web-sdk...")
  const files = plan(next, "test:web").targets.filter(t => t.rule === "Shell.Test")
  const ci = read(original, ".github/workflows/web-sdk-tests.yml").match(/for file in ([^;]+); do/)[1]
  const expected = run(join(original, "packages/web-sdk"), "git", "ls-files", "--", ...ci.split(" ").map(x => ":(glob)" + x)).split("\n")
  assert.equal(expected.length, 154)
  assert.deepEqual(files.map(t => t.argv.at(-1)).sort(), expected.sort())
  git(next, "-c", "user.name=Eval", "-c", "user.email=eval@example.invalid", "commit", "-qm", "Local test baseline")
  const file = join(next, "packages/web-sdk/tests/BrowserWalletSigner.test.ts")
  const clean = readFileSync(file,"utf8")
  appendFileSync(file, "\n// edit\n")
  const affected = (...args) => JSON.parse(bun(next,"run","test:affected",...args,"--format","json"))
  assert.deepEqual(affected("--list").targets.map(t=>t.label), ["//.smithers/web:tests_BrowserWalletSigner.test.ts"])
  assert.ok(affected().ok)
  appendFileSync(file, '\nthrow new Error("deliberate failure from eval")\n')
  const failure = spawnSync("bun", ["run","test:affected","--format","json"],{ cwd: next, encoding:"utf8" })
  assert.equal(failure.status, 1)
  assert.match(failure.stderr, /deliberate failure from eval/)
  writeFileSync(file, clean + "\n// repair\n")
  assert.ok(affected().ok)
  writeFileSync(file, clean)
  assert.equal(affected("--list","--files","packages/web-sdk/src/index.ts").targets.length,154)
  const build = () => JSON.parse(bun(next,"run","all","build","//.smithers:build_packages_bootstrap","--format","json"))
  assert.equal(build().counts.ran, 1)
  rmSync(join(next, "packages/bootstrap/dist"), {recursive:true})
  assert.equal(build().counts.hit, 1)
  assert.ok(read(next,"packages/bootstrap/dist/index.js").length)
  assert.equal(git(next,"status","--porcelain"), "")
  console.log("PASS GitHub gates, 154 Web SDK files, edit, failure, repair, shared change, cache restoration")
} finally {
  rmSync(temp, {recursive:true,force:true})
}
