import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { seeded } from "../bench/claims.ts"
import { capture, check, type Files, safePath } from "../src/evidence.ts"

/** A repository in memory. Successors share a base name, as in a checkout. */
const tree = (files: Record<string, string>): Files => ({
  read: (path) => files[path],
  successors: (path) => Object.keys(files).filter((other) => other.split("/").at(-1) === path.split("/").at(-1)),
  naming: (word) => Object.keys(files).filter((path) => files[path]!.includes(word))
})

/** Captures `text` from `quote` in the old file and checks it against the new files. */
const after = (text: string, path: string, before: string, quote: string, now: Record<string, string>) =>
  check(text, capture(text, [{ path, quote }], tree({ [path]: before })), tree(now))

const manifest = (scripts: string, more = "") => `{\n  "name": "shop",\n  "scripts": {\n${scripts}\n  }${more}\n}\n`

describe("a statement that still holds stays current", () => {
  const text = "retry takes (task, attempts)."
  const quote = "export const retry = (task: Task, attempts: number = 3): Result => {"
  const before = `import x from "x"\n\n${quote}\n  return run(task)\n}\n`
  const same: Record<string, string> = {
    "lines moved": `// a new header\nconst y = 1\n\n${before}`,
    "rewrapped with a trailing comma":
      `export const retry = (\n  task: Task,\n  attempts: number = 3,\n): Result => {\n  return run(task)\n}\n`,
    "comment added": before.replace("export", "/** Runs it. */\nexport").replace("=> {", "=> { // hot"),
    "only the body edited": `${quote}\n  return walk(task, 9)\n}\n`,
    "a type the claim never mentions": before.replace("attempts: number", "attempts: Count")
  }
  for (const [name, now] of Object.entries(same)) {
    it(name, () => assert.equal(after(text, "a.ts", before, quote, { "a.ts": now }).status, "current"))
  }
  it("quote style and digit separators", () => {
    const before = `const LIMIT = 2_048 // "fast"\n`
    const now = after("LIMIT is 2048 in 'fast' mode", "a.ts", before, "const LIMIT = 2_048", {
      "a.ts": "const LIMIT = 2048;\n"
    })
    assert.equal(now.status, "current")
  })
  it("a file renamed or moved", () => {
    const now = after(text, "src/a.ts", before, quote, { "packages/core/a.ts": before, "src/b.ts": "export {}\n" })
    assert.deepEqual(now, { status: "current", path: "packages/core/a.ts" })
  })
  it("a symbol moved to a file of another name", () => {
    const now = after(text, "a.ts", before, quote, { "a.ts": "export {}\n", "retry-policy.ts": before })
    assert.deepEqual(now, { status: "current", path: "retry-policy.ts" })
  })
})

describe("a value that moved on is rewritten", () => {
  const cases: Array<[string, string, string, string, string]> = [
    [
      "a number",
      "busyTimeoutMs is 10000.",
      "export const busyTimeoutMs = 10_000",
      "export const busyTimeoutMs = 30_000",
      "busyTimeoutMs is 30000."
    ],
    [
      "a command",
      "The test script runs `jest --ci`.",
      `    "test": "jest --ci",`,
      `    "test": "vitest run",`,
      "The test script runs `vitest run`."
    ],
    [
      "a command holding quotes",
      "lint runs eslint src",
      `    "lint": "eslint src",`,
      `    "lint": "eslint \\"src/**\\" && tsc",`,
      `lint runs eslint "src/**" && tsc`
    ],
    [
      "a version range",
      "It depends on effect 4.0.1.",
      `    "effect": "4.0.1"`,
      `    "effect": "^4.1.0"`,
      "It depends on effect ^4.1.0."
    ],
    [
      "an added parameter",
      "open takes (path, mode).",
      "export function open(path: string, mode: number) {",
      "export function open(path: string, mode: number, flags?: Map<string, number>) {",
      "open takes (path, mode, flags)."
    ],
    [
      "a removed parameter",
      "open takes (path, mode, flags).",
      "export function open(path: string, mode: number, flags: Flags) {",
      "export function open(path: string, flags: Flags) {",
      "open takes (path, flags)."
    ],
    [
      "a list of names",
      "KINDS is flow, agent, user",
      `export const KINDS = ["flow", "agent", "user"]`,
      `export const KINDS = ["flow", "agent", "team", "user"]`,
      "KINDS is flow, agent, team, user"
    ],
    [
      "a list whose elements moved",
      "KINDS is a, b, c, d, e, f",
      `export const KINDS = ["a", "b", "c", "d", "e", "f"]`,
      `export const KINDS = ["d", "e", /* new */ "x", "y", "z", "w"]`,
      "KINDS is d, e, x, y, z, w"
    ],
    [
      "a list and a value in it",
      "open takes (path, retries), retries being 3 at first.",
      "export function open(path: string, retries = 3) {",
      "export function open(path: string, mode: Mode, retries = 5) {",
      "open takes (path, mode, retries), retries being 5 at first."
    ]
  ]
  for (const [name, text, quote, now, expected] of cases) {
    it(name, () => {
      const verdict = after(text, "a.ts", `{\n${quote}\n}\n`, quote, { "a.ts": `{\n${now}\n}\n` })
      assert.equal(verdict.status, "changed")
      assert.equal("text" in verdict ? verdict.text : undefined, expected)
    })
  }
})

describe("what cannot be rewritten is shown, not guessed", () => {
  it("a claim that paraphrases the value", () => {
    const quote = "export const maxTokens = 2048"
    const verdict = after("The recall budget is two kilobytes by default.", "a.ts", `${quote}\n`, quote, {
      "a.ts": "export const maxTokens = 4096\n"
    })
    assert.deepEqual(verdict, { status: "changed", path: "a.ts", now: "export const maxTokens = 4096" })
  })
  it("a value that became an expression", () => {
    const quote = "export const depth = 32"
    const verdict = after("depth is 32.", "a.ts", quote, quote, { "a.ts": "export const depth = limits.depth" })
    assert.deepEqual(verdict, { status: "changed", path: "a.ts", now: "export const depth = limits.depth" })
  })
  it("a parameter that became a structure", () => {
    const quote = "export function add(name: string, options: Options, log = console) {"
    const now = "export function add(name: string, { force, dir }: Options, log = console) {"
    const verdict = after("add takes (name, options, log).", "a.ts", quote, quote, { "a.ts": now })
    assert.deepEqual(verdict, { status: "changed", path: "a.ts", now })
  })
  it("moved to another file and edited too", () => {
    const quote = "export const maximumDepth = 32"
    const verdict = after("maximumDepth is 32.", "a.ts", quote, quote, { "b.ts": "export const maximumDepth = 64" })
    assert.deepEqual(verdict, { status: "changed", path: "b.ts", now: "export const maximumDepth = 64" })
  })
  it("a file that cannot be read is unverified", () => {
    const quote = "export const depth = 32"
    const anchors = capture("depth is 32.", [{ path: "a.ts", quote }], tree({ "a.ts": quote }))
    const verdict = check("depth is 32.", anchors, {
      read: () => {
        throw new Error("EACCES")
      },
      successors: () => []
    })
    assert.deepEqual(verdict, { status: "unverified", path: "a.ts", reason: "EACCES" })
  })
})

describe("decoys are not evidence", () => {
  it("a neighbouring line that got the same edit changes the claim once", () => {
    const quote = `    "react": "^17 || ^18",\n    "react-dom": "^17 || ^18"`
    const manifest = (lines: string) => `{\n  "peerDependencies": {\n${lines}\n  }\n}\n`
    const verdict = after("shop depends on react-dom ^17 || ^18.", "package.json", manifest(quote), quote, {
      "package.json": manifest(quote.replaceAll("^18", "^18 || ^19"))
    })
    assert.equal("text" in verdict ? verdict.text : undefined, "shop depends on react-dom ^17 || ^18 || ^19.")
  })
  it("the same line in another package does not keep a changed one alive", () => {
    const line = `    "test": "vitest"`
    const verdict = after("The test script runs `vitest`.", "a/package.json", manifest(line), line, {
      "a/package.json": manifest(`    "test": "bun test"`),
      "b/package.json": manifest(line)
    })
    assert.equal("text" in verdict ? verdict.text : undefined, "The test script runs `bun test`.")
  })
  it("the same line under another owner does not hide a change", () => {
    const text = "The retry timeout is 30."
    const quote = "  timeout: 30"
    const before = `const retry = {\n${quote}\n}\nconst poll = {\n  timeout: 5\n}\n`
    const verdict = after(text, "a.ts", before, quote, {
      "a.ts": `const retry = {\n  timeout: 60\n}\nconst poll = {\n  timeout: 30\n}\n`
    })
    assert.equal("text" in verdict ? verdict.text : undefined, "The retry timeout is 60.")
  })
  it("a deleted subject is gone even when its name is still used", () => {
    const quote = "export const maxRetries = 3"
    const now = "// maxRetries was dropped\nrun(options.maxRetries ?? 5)\n"
    const verdict = after("maxRetries is 3.", "a.ts", quote, quote, { "a.ts": now })
    assert.equal(verdict.status, "gone")
  })
  it("two equally good new homes are not chosen between", () => {
    const line = `    "test": "vitest"`
    const verdict = after("The test script runs `vitest`.", "a/package.json", manifest(line), line, {
      "b/package.json": manifest(line),
      "c/package.json": manifest(line)
    })
    assert.equal(verdict.status, "gone")
  })
})

describe("capture refuses what it cannot stand on", () => {
  const files = tree({ "a.ts": "export const depth = 32\n" })
  const refusal = (path: string, quote: string) => {
    try {
      capture("depth is 32.", [{ path, quote }], files)
    } catch (cause) {
      return (cause as { code: string }).code
    }
    return "accepted"
  }
  it("a quote the file does not hold", () => {
    assert.equal(refusal("a.ts", "export const depth = 64"), "evidence_not_found")
  })
  it("a quote that stops inside a longer value", () => {
    assert.equal(refusal("a.ts", "export const depth = 3"), "evidence_not_found")
  })
  it("a quote the file holds twice", () => {
    const twice = tree({ "a.ts": "const retry = {\n  timeout: 30\n}\nconst poll = {\n  timeout: 30\n}\n" })
    const quoting = (quote: string) => () => capture("The poll timeout is 30.", [{ path: "a.ts", quote }], twice)
    assert.throws(quoting("timeout: 30"), /holds the quoted lines at 2, 5/)
    assert.deepEqual(quoting("const poll = {\n  timeout: 30")().at(-1)!.trail, ["const poll = {"])
  })
  it("a file that does not exist", () => assert.equal(refusal("b.ts", "export const depth = 32"), "evidence_not_found"))
  it("an empty quote", () => assert.equal(refusal("a.ts", " \n"), "evidence_empty"))
  it("a path outside the repository", () => assert.equal(refusal("../a.ts", "x"), "evidence_path"))
  it("only plain relative paths are safe", () => {
    assert.deepEqual(
      ["a/b.ts", "/etc/hosts", "a/../b", "./a", "a//b", "C:\\x", "", "a\0b"].map(safePath),
      [true, false, false, false, false, false, false, false]
    )
  })
})

/**
 * Generated repositories with known edits. The generator knows the truth, so
 * every verdict can be marked right or wrong.
 */
describe("generated edits", () => {
  const words = "alpha bravo delta echo golf hotel india kilo lima mike oscar papa quebec romeo sierra tango".split(" ")
  it("never states a value the file no longer holds (4,000 seeded edits)", () => {
    const random = seeded(4385)
    const pick = (n: number) => Math.floor(random() * n)
    const capital = (word: string) => word.replace(/^./, (letter) => letter.toUpperCase())
    const name = () => `${words[pick(16)]}${capital(words[pick(16)]!)}${pick(90) + 10}`
    const tally = { current: 0, rewritten: 0, shown: 0, gone: 0 }
    for (let round = 0; round < 4_000; round++) {
      const names = [...new Set(Array.from({ length: 6 }, name))]
      const values = names.map(() => pick(9_000) + 100)
      const render = (values: ReadonlyArray<number | undefined>, wide: boolean) =>
        names.flatMap((name, at) =>
          values[at] === undefined ? [] : [
            ...(random() < 0.3 ? [`// ${words[pick(16)]} ${pick(9_000)}`] : []),
            wide && random() < 0.5 ? `export const ${name} =\n  ${values[at]};` : `export const ${name} = ${values[at]}`
          ]
        ).join("\n")
      const target = pick(names.length)
      const quote = `export const ${names[target]} = ${values[target]}`
      const text = `${names[target]} is ${values[target]}.`
      const before = render(values, false)
      const edited: Array<number | undefined> = values.map((value) => random() < 0.3 ? pick(9_000) + 100 : value)
      if (random() < 0.2) edited[target] = undefined
      const verdict = after(text, "a.ts", before, quote, { "a.ts": render(edited, true) })
      const truth = edited[target]
      if (truth === undefined) {
        assert.equal(verdict.status, "gone", `${text} was deleted`)
        tally.gone++
      } else if (truth === values[target]) {
        assert.equal(verdict.status, "current", `${text} still holds`)
        tally.current++
      } else {
        assert.equal(verdict.status, "changed", `${text} is ${truth} now`)
        const said = "text" in verdict ? verdict.text : undefined
        if (said === undefined) tally.shown++
        else {
          assert.equal(said, `${names[target]} is ${truth}.`)
          tally.rewritten++
        }
      }
    }
    assert.ok(tally.current > 1_000 && tally.rewritten > 500 && tally.gone > 500, JSON.stringify(tally))
  })
})
