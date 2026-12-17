// Shadow only. A proposed skip is never a CI verdict. Compare against a full
// run in the same environment, even when the proposed plan is empty.
import { isAffectedBy } from "../../src/contract/Closure.vibe"
import { basename, dirname, relative } from "node:path"

export const commands = {
  rust: { build: ["cargo", "build", "--locked"], test: ["cargo", "test", "--locked"], lint: ["cargo", "clippy", "--locked", "--lib"] },
  go: { build: ["go", "build", "./..."], test: ["go", "test", "./..."], lint: ["go", "vet", "-printf", "./..."] },
  zig: { build: ["zig", "build", "examples", "-j2"], test: ["zig", "test", "clap.zig"], lint: ["zig", "fmt", "--check", "build.zig", "clap.zig", "example", "clap"] },
  python: { build: ["python", "-m", "build", "--wheel", "--no-isolation", "--outdir", "../wheels"], test: ["pytest", "-v", "tests"], lint: ["ruff", "check", "src", "tests"] }
}

// Read the tool's package graph once per immutable starting tree. Only
// modifications of existing leaves can reuse it. A new file needs discovery.
export function discover(language, root, run, files) {
  if (language === "go") {
    const rows = run(["go", "list", "-json", "./..."]).trim().split(/\n}\s*(?=\{)/)
    return rows.map((text, i) => JSON.parse(i === rows.length - 1 ? text : text + "}")).map(p => ({
      name: p.ImportPath, dir: relative(root, p.Dir),
      imports: p.Imports ?? [], testImports: [...p.TestImports ?? [], ...p.XTestImports ?? []],
      sources: [...p.GoFiles ?? [], ...p.EmbedFiles ?? []],
      tests: [...p.TestGoFiles ?? [], ...p.XTestGoFiles ?? [], ...p.TestEmbedFiles ?? [], ...p.XTestEmbedFiles ?? []],
      opaque: !!(p.CgoFiles || p.Error || p.Incomplete || p.Module?.Replace)
    }))
  }
  if (language === "rust") {
    const meta = JSON.parse(run(["cargo", "metadata", "--format-version=1", "--locked", "--no-deps"]))
    if (meta.packages.length !== 1 || meta.packages[0].targets.some(t => t.kind.includes("custom-build"))) return []
    return meta.packages[0].targets.filter(t => t.kind.includes("test")).map(t => ({
      name: t.name, file: relative(root, t.src_path)
    }))
  }
  if (language === "python") {
    // Click imports helpers from other test modules. Limit file selection to
    // collected leaves. Dynamic loading still requires the native oracle.
    const imports = JSON.parse(run(["python", "-c", `import ast,json,pathlib
names=set()
for f in pathlib.Path("tests").rglob("*.py"):
    for node in ast.walk(ast.parse(f.read_bytes())):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            names.update(alias.name.split(".")[-1] for alias in node.names)
            if isinstance(node, ast.ImportFrom) and node.module:
                names.add(node.module.split(".")[-1])
print(json.dumps(sorted(names)))`]))
    const nodes = run(["pytest", "--collect-only", "-q", "tests"])
    return files.filter(f => /^tests\/test_\w+\.py$/.test(f) && !imports.includes(basename(f, ".py")) && nodes.includes(f + "::"))
  }
  const builds = run(["zig", "build", "examples", "--verbose", "-j2"])
  return files.filter(f => builds.includes("-Mroot=" + root + "/" + f + " ") && /^example\/\w[\w-]*\.zig$/.test(f))
}

// As in the TypeScript splitter, global inputs stay broad. Graph traversal
// stops at test-only edges: consumers import a library, never its test code.
function goPlan(graph, file, full) {
  if (!graph.length || graph.some(p => p.opaque)) return full
  const owner = graph.find(p => p.dir === dirname(file) && (p.sources.includes(basename(file)) || p.tests.includes(basename(file))))
  if (!owner || graph.some(p => p !== owner && [...p.sources, ...p.tests].some(f => [p.dir, f].filter(Boolean).join("/") === file))) return full
  const testOnly = owner.tests.includes(basename(file)) && !owner.sources.includes(basename(file))
  if (!testOnly && !owner.sources.includes(basename(file))) return full
  const changed = new Set([owner.name])
  if (!testOnly) {
    for (const name of changed) {
      for (const p of graph) if (p.imports.includes(name)) changed.add(p.name)
    }
  }
  const targets = graph.filter(p => changed.has(p.name) ||
    (!testOnly && p.testImports.some(name => changed.has(name)))).map(p => p.name)
  return { ...(testOnly ? {} : { build: ["go", "build", ...changed] }),
    test: ["go", "test", ...targets], lint: ["go", "vet", "-printf", ...targets] }
}

export function plan(language, graph, before, after, coarse = false) {
  const full = commands[language]
  if (!full) throw new Error("Unknown benchmark language")
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter(f => before.get(f) !== after.get(f))
  if (!changed.length) return {}
  if (changed.length !== 1 || !before.has(changed[0]) || !after.has(changed[0])) return full
  const [file] = changed
  const closure = {
    strategy: language, entries: [], packages: [], unresolved: [], dynamic: [],
    files: [...before].filter(([path]) => path !== "README.md")
      .map(([path, digest]) => ({ path, digest }))
  }
  // A wheel includes its README. Never treat documentation as universally inert.
  if (!isAffectedBy(closure, changed)) return language === "python" ? { build: full.build } : {}
  if (coarse) return full
  if (language === "go") return goPlan(graph, file, full)
  if (language === "rust") {
    const target = graph.find(t => t.file === file)
    if (target) return { test: [...full.test, "--test", target.name] }
  }
  if (language === "python" && graph.includes(file)) {
    return { test: ["pytest", "-v", file], lint: ["ruff", "check", file] }
  }
  if (language === "zig" && graph.includes(file)) {
    return { build: full.build, lint: ["zig", "fmt", "--check", file] }
  }
  return full
}
