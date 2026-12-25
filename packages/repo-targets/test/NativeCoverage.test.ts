import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { expect, it } from "vitest"

// Vitest can write C:/... where node:path on Windows joins with backslashes.
// Match the complete real path. Two entries for one file would split its counters.
const coverageKey = (keys: ReadonlyArray<string>, path: string, resolve = (name: string) => name) => {
  const normalize = (name: string) =>
    /^[a-z]:[\\/]/i.test(name) ? name[0]!.toUpperCase() + name.slice(1).replaceAll("\\", "/") : name
  const expected = normalize(resolve(path))
  const matches = keys.filter((key) => normalize(resolve(key)) === expected)
  expect(matches, path).toHaveLength(1)
  return matches[0]!
}

const coverageFor = (root: string) => {
  const report = JSON.parse(readFileSync(join(root, "coverage/coverage-final.json"), "utf8"))
  // The runner can supply an 8.3 temp path while Vite reports the expanded path.
  // Resolve both sides before counting matches, retaining the original report key.
  return (file: string) => report[coverageKey(Object.keys(report), join(root, file), realpathSync.native)]
}

it("matches one native coverage entry across Windows separators without merging files", () => {
  const path = "d:\\work\\native.ts"
  const key = "D:/work/native.ts"
  expect(coverageKey(["D:/other/native.ts", key], path)).toBe(key)
  expect(coverageKey([path], key)).toBe(path)
  expect(() => coverageKey([key, path], path)).toThrow()
  expect(() => coverageKey(["D:/other/native.ts"], path)).toThrow()
  expect(() => coverageKey(["/work/a/b.ts"], "/work/a\\b.ts")).toThrow()
})

it("finds a report through a directory alias and rejects counters split across both paths", () => {
  const parent = mkdtempSync(join(tmpdir(), "vitest-coverage-alias-"))
  try {
    const root = join(realpathSync.native(parent), "project")
    mkdirSync(join(root, "coverage"), { recursive: true })
    const alias = join(parent, "alias")
    symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir")
    const file = join(root, "native.ts")
    const viaAlias = join(alias, "native.ts")
    const report = join(root, "coverage/coverage-final.json")
    writeFileSync(file, "export {}")
    writeFileSync(report, JSON.stringify({ [file]: { hits: 1 } }))
    expect(coverageFor(alias)("native.ts")).toEqual({ hits: 1 })
    writeFileSync(report, JSON.stringify({ [viaAlias]: { hits: 2 } }))
    expect(coverageFor(root)("native.ts")).toEqual({ hits: 2 })
    writeFileSync(report, JSON.stringify({ [file]: {}, [viaAlias]: {} }))
    expect(() => coverageFor(root)("native.ts")).toThrow()
  } finally {
    rmSync(parent, { recursive: true, force: true })
  }
})

it("does not credit native tsx copies with Vite-transformed coverage", () => {
  // Coverage filenames use real paths, including through macOS TMPDIR aliases.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "vitest-native-coverage-")))
  const require = createRequire(import.meta.url)
  const loaderRequire = createRequire(new URL("../../smithers/build/build-cli/package.json", import.meta.url))
  const tsx = pathToFileURL(loaderRequire.resolve("tsx/esm/api")).href
  const source = `export const neverCalled = (n: number): number => {
  if (n > 0) return n * 2
  return -n
}

export const called = (n: number): number => {
  if (n > 0) return n + 1
  return n - 1
}
`
  try {
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir")
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(root, "native.ts"), source)
    writeFileSync(join(root, "plain.cjs"), source.replaceAll(": number", "").replaceAll("export const ", "exports."))
    writeFileSync(join(root, "mixed.ts"), source)
    writeFileSync(join(root, "vitest.config.mjs"), `export default {
  test: {
    include: ["probe.test.ts"],
    coverage: { enabled: true, provider: "v8", include: ["native.ts", "mixed.ts", "plain.cjs"], reporter: ["json"] }
  }
}`)
    writeFileSync(join(root, "probe.test.ts"), `import { tsImport } from ${JSON.stringify(tsx)}
import { expect, it } from "vitest"
import { called } from "./mixed.ts"
import { createRequire } from "node:module"
it("executes native copies alongside one Vite copy", async () => {
  expect(called(1)).toBe(2)
  expect(createRequire(import.meta.url)("./plain.cjs").called(1)).toBe(2)
  for (const name of ["native", "mixed"]) {
    const native = await tsImport("./" + name + ".ts", import.meta.url)
    expect(native.called(1)).toBe(2)
  }
})
`)
    execFileSync(process.execPath, [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", "--root", root, "--maxWorkers=1"], {
      cwd: root,
      timeout: 60_000,
      stdio: "pipe",
      env: { ...process.env, FORCE_COLOR: "0" }
    })
    const coverage = coverageFor(root)
    for (const name of ["native", "mixed", "plain"]) {
      const file = coverage(name + (name === "plain" ? ".cjs" : ".ts"))
      expect(file, name).toBeDefined()
      const functions = Object.entries(file.fnMap) as Array<[string, { loc: { start: { line: number } } }]>
      const never = functions.find(([, fn]) => fn.loc.start.line === 1)
      const called = functions.find(([, fn]) => fn.loc.start.line === 6)
      expect(never, name).toBeDefined()
      expect(called, name).toBeDefined()
      expect(file.f[never![0]], name + " uncalled function").toBe(0)
      if (name !== "mixed") {
        expect(Object.values(file.s), "native-only statements").toEqual(expect.arrayContaining([0]))
        expect(file.f[called![0]], "native-only calls are conservatively uncredited").toBe(0)
      } else {
        expect(file.f[called![0]], "Vite calls remain covered").toBeGreaterThan(0)
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it("remaps a child's tsx-rewritten declaration module through Node's source map", () => {
  // `smithers-build`'s `src/main.js` evaluates `src/main.ts` through `importDeclarationModule`, so tsx rewrites it
  // in a child no worker imports it in. A child's hits must land on the file as written: alone for a file only the
  // child runs, and on Vite's counters, never beside them, for a file a worker imported too.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "vitest-loader-child-coverage-")))
  const require = createRequire(import.meta.url)
  const resolution = new URL("../../smithers/build/build-cli/src/effect-resolution.js", import.meta.url).href
  try {
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir")
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(root, "declaration.ts"), `type Label = { readonly text: string }

export const neverCalled = (label: Label): string => {
  return label.text.toUpperCase()
}

export const describe = (n: number): Label => {
  if (n > 0) return { text: "positive" }
  return { text: "other" }
}

if (process.env.CHILD === "1") console.log(describe(1).text)
`)
    writeFileSync(join(root, "only.ts"), `const twice = (n: number): number => n * 2
export const unused = (n: number): number => n + 1
console.log(twice(2))
`)
    writeFileSync(join(root, "entry.js"), `import { importDeclarationModule, installEffectResolution } from ${JSON.stringify(resolution)}
installEffectResolution()
await importDeclarationModule(new URL("./declaration.ts", import.meta.url).href, import.meta.url)
await importDeclarationModule(new URL("./only.ts", import.meta.url).href, import.meta.url)
`)
    writeFileSync(join(root, "vitest.config.mjs"), `export default {
  test: {
    include: ["probe.test.ts"],
    coverage: { enabled: true, provider: "v8", autoAttachSubprocess: true, include: ["declaration.ts", "only.ts"], reporter: ["json"] }
  }
}`)
    writeFileSync(join(root, "probe.test.ts"), `import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { describe } from "./declaration.ts"
it("takes one arm here and the other in a tsx child", () => {
  expect(describe(-1).text).toBe("other")
  const env = { ...process.env, CHILD: "1" }
  expect(execFileSync(process.execPath, ["entry.js"], { encoding: "utf8", env }).trim()).toBe("positive\\n4")
})
`)
    execFileSync(process.execPath, [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", "--root", root, "--maxWorkers=1"], {
      cwd: root,
      timeout: 60_000,
      stdio: "pipe",
      env: { ...process.env, FORCE_COLOR: "0" }
    })
    const coverage = coverageFor(root)
    let file = coverage("declaration.ts")
    const hits = (line: number) =>
      (Object.entries(file.statementMap) as Array<[string, { start: { line: number } }]>)
        .filter(([, location]) => location.start.line === line).map(([id]) => file.s[id])
    const calls = (line: number) =>
      (Object.entries(file.fnMap) as Array<[string, { loc: { start: { line: number } } }]>)
        .filter(([, fn]) => fn.loc.start.line === line).map(([id]) => file.f[id])
    const sorted = (counts: Array<number>) => counts.sort((left, right) => left - right)
    // Vite's counters only: eight statements, two functions and two two-arm branches.
    expect(Object.keys(file.s), "statements").toHaveLength(8)
    expect(Object.keys(file.f), "functions").toHaveLength(2)
    expect(sorted(Object.values(file.b).flat() as Array<number>), "branch arms").toEqual([1, 1, 1, 1])
    // Line 12's guard and line 8's test run in both processes; their arms run only in the child.
    expect(sorted(hits(12)), "child's log").toEqual([1, 2])
    expect(sorted(hits(8)), "child's return").toEqual([1, 2])
    expect(hits(9), "worker's return").toEqual([1])
    expect(calls(7), "called in both").toEqual([2])
    expect(calls(3), "uncalled function").toEqual([0])
    expect(hits(4), "uncalled body").toEqual([0])
    file = coverage("only.ts")
    expect(calls(1), "child-only call").toEqual([1])
    expect(calls(2), "child-only uncalled function").toEqual([0])
    expect(hits(3), "child-only statement").toEqual([1])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it("counts a tsx child's arms on Vite's counters where the two conversions disagree on columns", () => {
  // Vite's map and tsx's map place one node's start and end at different columns, so two conversions of the file
  // keyed their counters apart and the child's arms reported 0. The child's hits now convert through Vite's code.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "vitest-loader-columns-coverage-")))
  const require = createRequire(import.meta.url)
  const resolution = new URL("../../smithers/build/build-cli/src/effect-resolution.js", import.meta.url).href
  try {
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir")
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(root, "writer.ts"), `type Sink = { readonly write: (text: string) => string }

const sinkOf = (name: string): Sink => ({ write: (text: string) => name + ":" + text })

export const writerOf = (child: boolean, stdout?: Sink, stderr?: Sink) =>
  child
    ? (stream: string, text: string) =>
      (stream === "stdout" ?
        stdout ?? sinkOf("out") :
        stderr ?? sinkOf("err")).write(text)
    : (stream: string, text: string) => stream + "=" + text

if (process.env.CHILD === "1") {
  const write = writerOf(true)
  console.log(write("stdout", "a"), write("stderr", "b"))
  const given = writerOf(true, sinkOf("o"), sinkOf("e"))
  console.log(given("stdout", "c"), given("stderr", "d"))
}
`)
    writeFileSync(join(root, "entry.js"), `import { importDeclarationModule, installEffectResolution } from ${JSON.stringify(resolution)}
installEffectResolution()
await importDeclarationModule(new URL("./writer.ts", import.meta.url).href, import.meta.url)
`)
    writeFileSync(join(root, "vitest.config.mjs"), `export default {
  test: {
    include: ["probe.test.ts"],
    coverage: { enabled: true, provider: "v8", autoAttachSubprocess: true, include: ["writer.ts"], reporter: ["json"] }
  }
}`)
    writeFileSync(join(root, "probe.test.ts"), `import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { writerOf } from "./writer.ts"
it("writes plainly here and through sinks in a tsx child", () => {
  expect(writerOf(false)("stdout", "x")).toBe("stdout=x")
  const env = { ...process.env, CHILD: "1" }
  expect(execFileSync(process.execPath, ["entry.js"], { encoding: "utf8", env }).trim()).toBe("out:a err:b\\no:c e:d")
})
`)
    execFileSync(process.execPath, [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", "--root", root, "--maxWorkers=1"], {
      cwd: root,
      timeout: 60_000,
      stdio: "pipe",
      env: { ...process.env, FORCE_COLOR: "0" }
    })
    const coverage = coverageFor(root)
    const file = coverage("writer.ts")
    const arms = (line: number) =>
      (Object.entries(file.branchMap) as Array<[string, { loc: { start: { line: number } } }]>)
        .filter(([, branch]) => branch.loc.start.line === line).map(([id]) => file.b[id])
    // The worker takes the plain writer; the child takes both streams with and without sinks.
    expect(arms(6), "child or plain writer").toEqual([[2, 1]])
    expect(arms(8), "stdout or stderr").toEqual([[2, 2]])
    expect(arms(9), "given or default stdout").toEqual([[2, 1]])
    expect(arms(10), "given or default stderr").toEqual([[2, 1]])
    expect(Object.values(file.s).filter((hits) => hits === 0), "statements left uncovered").toEqual([])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it("keeps a child's native script of a worker-imported file off Vite's transformed offsets", () => {
  // Vite's SSR transform rewrites `import` and every imported binding, so a worker's script of `shared.js` indexes
  // other offsets than a child's native script of the same file. Merging the two scripts read one through the
  // other's offsets: a function the child called stayed uncalled while blocks around it gained hits.
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "vitest-native-child-coverage-")))
  const require = createRequire(import.meta.url)
  try {
    symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(root, "node_modules"), "dir")
    writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }))
    writeFileSync(join(root, "shared.js"), `import { basename } from "node:path"

export const neverCalled = (name) => {
  return basename(name).toUpperCase()
}

export const inWorker = (n) => {
  if (n > 0) return basename("w" + n)
  return "none"
}

export const inChild = (n) => {
  if (n > 0) return basename("c" + n)
  return "none"
}
`)
    writeFileSync(join(root, "vitest.config.mjs"), `export default {
  test: {
    include: ["probe.test.ts"],
    coverage: { enabled: true, provider: "v8", autoAttachSubprocess: true, include: ["shared.js"], reporter: ["json"] }
  }
}`)
    writeFileSync(join(root, "probe.test.ts"), `import { execFileSync } from "node:child_process"
import { expect, it } from "vitest"
import { inWorker } from "./shared.js"
it("calls one function here and another in a native child", () => {
  expect(inWorker(1)).toBe("w1")
  const child = "import { inChild } from './shared.js'; console.log(inChild(1))"
  expect(execFileSync(process.execPath, ["--input-type=module", "-e", child], { encoding: "utf8" }).trim()).toBe("c1")
})
`)
    execFileSync(process.execPath, [join(dirname(require.resolve("vitest/package.json")), "vitest.mjs"), "run", "--root", root, "--maxWorkers=1"], {
      cwd: root,
      timeout: 60_000,
      stdio: "pipe",
      env: { ...process.env, FORCE_COLOR: "0" }
    })
    const coverage = coverageFor(root)
    const file = coverage("shared.js")
    const hits = (line: number) =>
      (Object.entries(file.statementMap) as Array<[string, { start: { line: number } }]>)
        .filter(([, location]) => location.start.line === line).map(([id]) => file.s[id])
    const calls = (line: number) =>
      (Object.entries(file.fnMap) as Array<[string, { loc: { start: { line: number } } }]>)
        .filter(([, fn]) => fn.loc.start.line === line).map(([id]) => file.f[id])
    expect(Object.keys(file.f), "functions").toHaveLength(3)
    expect(calls(3), "uncalled function").toEqual([0])
    expect(hits(4), "uncalled body").toEqual([0])
    expect(calls(7), "worker's call").toEqual([1])
    expect(hits(8), "worker's test and return").toEqual([1, 1])
    expect(hits(9), "worker's fallback").toEqual([0])
    expect(calls(12), "child's call").toEqual([1])
    expect(hits(13), "child's test and return").toEqual([1, 1])
    expect(hits(14), "child's fallback").toEqual([0])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}, 90_000)

it("waits for a subprocess coverage write and rejects persistent truncation without losing inputs", () => {
  const check = fileURLToPath(new URL("../test-utils/subprocess-coverage.mjs", import.meta.url))
  execFileSync(process.execPath, [check], { timeout: 15_000 })
}, 20_000)
