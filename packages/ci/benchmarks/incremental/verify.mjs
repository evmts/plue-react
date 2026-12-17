// node --import vibelang/register --test benchmarks/incremental/verify.mjs
import { strict as assert } from "node:assert"
import { test } from "node:test"
import { commands, discover, plan } from "./plan.mjs"

function edit(language, graph, file, coarse = false) {
  return plan(language, graph, new Map([[file, "old"]]), new Map([[file, "new"]]), coarse)
}

const graph = discover("go", "/repo", () => [
  { ImportPath: "a", Dir: "/repo/a", GoFiles: ["main.go"], EmbedFiles: ["icon"], XTestGoFiles: ["a_test.go"] },
  { ImportPath: "b", Dir: "/repo/b", Imports: ["a"] },
  { ImportPath: "c", Dir: "/repo/c", Imports: ["b"] },
  { ImportPath: "d", Dir: "/repo/d", TestImports: ["c"] },
  { ImportPath: "e", Dir: "/repo/e", Imports: ["d"] }
].map(p => JSON.stringify(p, null, 2)).join("\n"), [])

test("Go propagates source and embed changes until a test edge", () => {
  for (const file of ["a/icon", "a/main.go"]) {
    const actions = edit("go", graph, file)
    assert.deepEqual(actions.build, ["go", "build", "a", "b", "c"])
    assert.deepEqual(actions.test, ["go", "test", "a", "b", "c", "d"])
  }
})
test("Go external test changes do not invalidate consumers", () => {
  const result = edit("go", graph, "a/a_test.go")
  assert.deepEqual(result, { test: ["go", "test", "a"], lint: ["go", "vet", "-printf", "a"] })
  assert.equal(edit("go", [...graph, { opaque: true }], "a/a_test.go"), commands.go)
  assert.equal(edit("go", graph, "go.mod"), commands.go)
})
test("Cargo selects a declared integration test only for a single simple package", () => {
  const target = { name: "suite", src_path: "/repo/tests/api.rs", kind: ["test"] }
  const load = packages => discover("rust", "/repo", () => JSON.stringify({ packages }), [])
  const pkg = { targets: [target] }
  const suite = load([pkg])
  assert.deepEqual(edit("rust", suite, "tests/api.rs"), { test: ["cargo", "test", "--locked", "--test", "suite"] })
  assert.equal(edit("rust", suite, "src/lib.rs"), commands.rust)
  assert.deepEqual(load([pkg, pkg]), [])
  assert.deepEqual(load([{ targets: [target, { kind: ["custom-build"] }] }]), [])
})
test("Python preserves wheel metadata, fixtures and imported test helpers", () => {
  const files = ["tests/test_args.py", "tests/test_options.py", "tests/conftest.py"]
  const py = discover("python", "/repo", ([bin]) =>
    bin === "pytest" ? files.map(f => f + "::test").join("\n") : '["test_options"]', files)
  assert.deepEqual(py, [files[0]])
  assert.equal(edit("python", py, files[1]), commands.python)
  assert.equal(edit("python", py, files[2]), commands.python)
  assert.deepEqual(edit("python", py, "README.md"), { build: commands.python.build })
  assert.deepEqual(edit("python", py, files[0]).test, ["pytest", "-v", files[0]])
})
test("Zig keeps the original build command and broadens for root changes", () => {
  const file = "example/simple.zig"
  const roots = discover("zig", "/repo", () => "zig build-exe -Mroot=/repo/" + file + " -ODebug", [file])
  assert.deepEqual(edit("zig", roots, file), { build: commands.zig.build, lint: ["zig", "fmt", "--check", file] })
  assert.equal(edit("zig", roots, "clap.zig"), commands.zig)
  assert.equal(edit("zig", [], file), commands.zig)
})
test("Added, deleted and multiple paths fall back to the complete baseline", () => {
  const empty = new Map()
  const one = new Map([["README.md", "before"]])
  const two = new Map([["README.md", "now"], ["new", "now"]])
  for (const [lang, full] of Object.entries(commands)) {
    for (const [a, b] of [[empty, one], [one, empty], [one, two]]) assert.equal(plan(lang, [], a, b), full)
    assert.deepEqual(plan(lang, [], one, one), {})
  }
  assert.equal(edit("go", graph, "a/a_test.go", true), commands.go)
  assert.throws(() => plan("unknown", [], empty, empty))
})
