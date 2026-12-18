/**
 * No fault case may focus, skip, or park itself unnoticed, and none may exist
 * under no gate.
 *
 * Ported from the Smithers 0.x `fault-skip-audit-gate` and `fault-only-todo-audit`
 * suites. Those drove a standalone `check-fault-skips.mjs` against synthetic
 * fixtures; the script is gone, so what survives is the audit itself, run
 * against the real matrix.
 *
 * Process-level scenarios live under the CLI's `test/faults/` tree; component
 * fault cases live with their owning package. Every package carrying cases
 * declares a `faults` target, so `//packages/...:faults` is
 * the whole matrix. That move deleted the manifest the old audit read
 * (`e2e/fault-matrix.json`) along with the runner that read it, so the two jobs
 * the manifest actually did — a case may not exist undeclared, and a case may
 * not skip undeclared — are done here instead, against the filesystem and the
 * package declarations that replaced it.
 *
 * The failure modes are different. A focused test (`.only`) silently drops
 * every other case in its file, and a `.todo` reports as a pass. Both are
 * refused outright, and so is an inverted expectation (`.fails`).
 *
 * `.fails` is refused for a narrow reason, and the reason is not "a matrix may
 * not contain a failing test". The opposite: when the product does not meet a
 * requirement the matrix is required to cover, the sanctioned form is a plain
 * test that fails, kept in the matrix with its owner cited in the case file,
 * and reported as a failure in the gate line. `requiredRedGates` below lists
 * the ones that exist, and this suite asserts they are still there. What
 * `.fails` does is turn exactly that test into a pass: the run goes green, the
 * gate line stops naming the defect, and the requirement is enforced by
 * nothing. So the rule is about the marking, not about the colour — state the
 * requirement as a plain failing test and record the shipped limitation in
 * `fault-gaps.md` beside this file.
 *
 * A required red gate is also a shipped limitation, and a shipped limitation
 * that is only written down in `fault-gaps.md` is written down where no reader
 * of the release looks. Each entry in `requiredRedGates` therefore names the
 * release-notes section that states the limitation, and this suite checks that
 * the fault-gaps row points at it.
 *
 * A conditional skip is legitimate — cases 12 and 21 need the `jj` binary —
 * but every one has to be listed here with the condition it skips on, so "this
 * case has not run in six months" is a fact somebody chose rather than one
 * nobody noticed.
 *
 * Run it with `node --test packages/repo-targets/contracts/fault-skips.test.mjs`.
 */
import assert from "node:assert/strict"
import ts from "typescript"
import { releaseGateCommand, releaseGates } from "../../../.smithers/flows/release/release-gates.mjs"
import { parseWorkflow } from "../../../.smithers/flows/release/release-rehearsal.mjs"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join, relative, sep, win32 } from "node:path"
import { describe, it } from "node:test"

import { libraryPackages } from "../scripts/workspace-packages.mjs"
import { repoRoot as root } from "../scripts/workspace-packages.mjs"

const packagesRoot = join(root, "packages")

/**
 * The tests that are required to exist, whatever colour they are.
 *
 * A required parity test is a promise the repository made for the release, and
 * the cheapest way to break one is to delete the test rather than the promise.
 * This map is what stops that: a gate listed here has to be in the
 * matrix, under its own title, or this suite fails and names it.
 */
const requiredGates = new Map([
  [
    "packages/smithers/test/faults/case31-cli-process-containment.test.ts",
    {
      title: [
        "automatically contains a crashed CLI's shell child and retires its durable record on replacement startup",
        "automatically contains a crashed CLI's mcp child and retires its durable record on replacement startup",
        "reaps a crashed CLI's shell group when its supervisor cannot perform automatic cleanup",
        "reaps a crashed CLI's mcp group when its supervisor cannot perform automatic cleanup"
      ],
      why: "The CLI must actually install durable containment under shell and MCP children, "
        + "escalate a shutdown that ignores TERM, refuse to reap children with a live owner, and "
        + "retire records correctly after automatic crash cleanup or actual replacement reaping. "
        + "A host-library test alone does not prove this CLI composition."
    }
  ],
  [
    "packages/smithers/test/faults/case03-cli-durable-recovery.test.ts",
    {
      title: [
        "recovers a real agent approval after the detached CLI process exits",
        "resumes a real agent timer after its deadline passes without a CLI process",
        "reads a pinned working tree through a real agent cell after CLI restart",
        "blocks unrecorded provider requests in the child-process fixture"
      ],
      why: "Real-binary recovery must exercise agent-created waits, a process boundary, and recorded-only "
        + "provider transport. The checkpoint case must read both the saved and changed live tree "
        + "through a resumed agent cell. Directly inserting approval or timer rows does not prove CLI recovery."
    }
  ],
  [
    "packages/smithers/test/faults/engine/case05-concurrent-timer-hosts.test.ts",
    {
      title: "arms two live hosts before one durable deadline and executes its continuation once",
      why: "The two-host timer race must keep both real hosts alive before the persisted deadline, "
        + "verify their re-arm records, and count the post-timer action independently of the journal. "
        + "A single-host restart or a count of deduplicated journal entries does not replace that proof."
    }
  ],
  [
    "packages/smithers/test/faults/engine/case22-secret-never-in-journal.test.ts",
    {
      title: "redacts the credential out of the operator's terminal",
      why: "case 22 must cover the logs as well as the journal. It was red at rc.0 "
        + "and went green when the redaction deliverable landed `@smthrs/journal` "
        + "`RedactedLogger`. It runs the real binary and reads its real stderr, so it is the only thing "
        + "that proves the redacting logger is installed under the durable engine rather than merely "
        + "exported. Deleting it retires the proof, not the requirement."
    }
  ]
])

/**
 * The subset of {@link requiredGates} that are expected to be RED right now.
 *
 * A requirement the product does not meet yet is enforced by a plain failing
 * test, not by prose, and a shipped limitation that is written down only in
 * `fault-gaps.md` is written down where no reader of the release looks. An
 * entry here therefore also has to name its section of the known-limitations
 * page, and the fault-gaps row has to link to it.
 *
 * Empty. Case 22's terminal-log half was the last entry. The nightly
 * reliability job now owns this matrix and never makes failures advisory.
 * A recorded limitation does not waive a required durability case.
 *
 * An entry is keyed like {@link requiredGates} and carries
 * `limitation: { row, anchor }`: `row` is how its fault-gaps row starts
 * (`| 22 |`) and `anchor` is the known-limitations link that row must carry.
 */
const requiredRedGates = new Map([])

const faultGaps = join(root, "packages", "repo-targets", "contracts", "fault-gaps.md")

/**
 * What a set of required red gates gets wrong, one message per defect.
 *
 * It reads its arguments rather than the module's maps so the rules can be
 * proven against a fixture while {@link requiredRedGates} is empty. A red gate
 * must also be a required gate, or nothing checks that its test still exists,
 * and its fault-gaps row must link its known-limitations section instead of
 * describing the limitation where no reader of the release looks.
 */
const redGateDefects = (redGates, gates, gaps) => {
  const rows = gaps.split("\n")
  return [...redGates].flatMap(([relative_, gate]) => {
    const defects = []
    if (!gates.has(relative_)) {
      defects.push(
        `${relative_} is listed as red by design and is not in requiredGates, so nothing checks that the test `
          + "still exists. Add it there as well."
      )
    }
    const row = rows.find((line) => line.startsWith(gate.limitation.row))
    if (row === undefined) {
      defects.push(`packages/repo-targets/contracts/fault-gaps.md has no ${gate.limitation.row} row for ${relative_}`)
    } else if (!row.includes(gate.limitation.anchor)) {
      defects.push(
        `the ${gate.limitation.row} row claims the limitation is recorded on the known-limitations page and does `
          + `not link to it. Link ${gate.limitation.anchor}.`
      )
    }
    return defects
  })
}

/**
 * The conditional skips the matrix is allowed to carry, and what each skips on.
 *
 * A file not listed here may contain no skip at all. Adding a row is the review
 * step: it states, in the repository, that a case does not always run.
 */
const allowedSkips = new Map([
  [
    "packages/smithers/test/faults/time-travel/case12-rewind-reverts-vcs.test.ts",
    "Needs the jj binary to rewind a real workspace. Skips locally without it and throws on CI."
  ],
  [
    "packages/smithers/flows/jj/test/faults/case21-jj-pointer-integrity.test.ts",
    "Needs the jj binary to take and restore real snapshots. Skips locally without it and throws on CI."
  ],
  [
    "packages/smithers/test/faults/burndown-infrastructure.test.ts",
    "The #3367 disk case needs a Microsandbox libkrun guest and the POSIX `msb-nice.sh` wrapper, "
      + "which exist on darwin and linux only. Skips on every other platform; the other cases always run."
  ]
])

/** Every TypeScript and VibeLang file under a package's `test/faults` tree. */
const walk = (directory) =>
  readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return walk(path)
    return entry.isFile() && /\.(?:ts|vibe)$/.test(path) ? [path] : []
  })

/**
 * Every library package, at any depth, that has a `test/faults` tree. Names are
 * paths under `packages/`, which is what reaches them.
 */
const faultPackages = libraryPackages(root)
  .map((entry) => entry.dir.slice("packages/".length))
  .filter((name) => {
    const directory = join(packagesRoot, name, "test", "faults")
    return existsSync(directory) && walk(directory).some((path) => /\.test\.(?:ts|vibe)$/.test(path))
  })
  .sort()

const matrixPath = (file, separator = sep) => file.split(separator).join("/")

const sources = faultPackages
  .flatMap((name) => walk(join(packagesRoot, name, "test", "faults")))
  .map((path) => ({ relative: matrixPath(relative(root, path)), text: readFileSync(path, "utf8") }))
  .sort((left, right) => left.relative.localeCompare(right.relative))

/** The test APIs Vitest exports, whose chains and options mark a case. */
const testApis = new Set(["it", "test", "describe", "suite"])

/** Modifiers that focus, park or invert a case: refused anywhere. */
const refusedModifiers = new Set(["only", "todo", "fails"])

/** Modifiers that skip a case on a condition: allowed only where {@link allowedSkips} says so. */
const skipModifiers = new Set(["skip", "skipIf", "runIf"])

/**
 * Every way `text` focuses, parks, inverts or skips a case, as
 * `{ line, kind, spelling }` with `kind` one of `refused` or `skip`.
 *
 * The TypeScript parser reads the file, so the spelling does not matter: a
 * chain rooted at a test API (`it`, `test`, `describe`, `suite`, or a local
 * name one of them is imported as) is refused when any link is `only`, `todo`
 * or `fails` (`it.concurrent.only`, `it.effect.fails`) and is a skip when any
 * link is `skip`, `skipIf` or `runIf` (`describe.sequential.skip`). An options
 * object written inline in such a call is read the same way by key
 * (`{ only: true }` is refused, `{ skip: true }` is a skip), and any other
 * `.skip(...)` call, such as `ctx.skip()` on a test context, is a skip.
 *
 * Known limit: options held in a variable (`it("x", options, fn)`) are not
 * followed. Review catches that spelling; this audit does not.
 */
export const caseMarkers = (path, text) => {
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
  const apis = new Set(testApis)
  for (const statement of file.statements) {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        if (testApis.has((element.propertyName ?? element.name).text)) apis.add(element.name.text)
      }
    }
  }
  const memberName = (node) =>
    ts.isPropertyAccessExpression(node)
      ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)
      ? node.argumentExpression.text
      : undefined
  // The links of a callee chain from its root outward, through calls such as `it.skipIf(c)(...)`.
  const chain = (node) => {
    if (ts.isIdentifier(node)) return [node.text]
    if (ts.isCallExpression(node) || ts.isTaggedTemplateExpression(node)) {
      return chain(ts.isCallExpression(node) ? node.expression : node.tag)
    }
    const name = memberName(node)
    return name === undefined ? [] : [...chain(node.expression), name]
  }
  const found = []
  const mark = (node, kind) =>
    found.push({ line: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1, kind, spelling: node.getText(file) })
  const visit = (node) => {
    const name = memberName(node)
    if (name !== undefined) {
      const links = chain(node)
      if (apis.has(links[0])) {
        if (refusedModifiers.has(name)) mark(node, "refused")
        else if (skipModifiers.has(name)) mark(node, "skip")
      } else if (name === "skip" && ts.isCallExpression(node.parent) && node.parent.expression === node) {
        mark(node, "skip")
      }
    }
    if (ts.isCallExpression(node) && apis.has(chain(node.expression)[0])) {
      for (const argument of node.arguments) {
        if (!ts.isObjectLiteralExpression(argument)) continue
        for (const property of argument.properties) {
          const key = property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
            ? property.name.text
            : undefined
          if (refusedModifiers.has(key)) mark(property, "refused")
          else if (key === "skip") mark(property, "skip")
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(file)
  return found
}

describe("the fault-suite skip audit", () => {
  it("matches Windows paths against the full required gate and conditional skip keys", () => {
    for (const key of [...requiredGates.keys(), ...allowedSkips.keys()]) {
      const file = win32.relative("D:/repo", win32.join("D:/repo", key))
      assert.equal(matrixPath(file, win32.sep), key)
    }
  })

  it("has sources to audit", () => {
    assert.ok(faultPackages.includes("smithers"), "the CLI must carry the process-level fault scenarios")
    assert.ok(sources.length > 15, `expected the matrix to be populated, found ${sources.length} files`)
  })

  it("refuses a focused, parked or inverted test", () => {
    // `.only` silently drops every other case in its file, `.todo` reports as a
    // pass, and `.fails` turns a failing required gate into a pass.
    for (const source of sources) {
      const refused = caseMarkers(source.relative, source.text).filter((marker) => marker.kind === "refused")
      assert.deepEqual(
        refused.map((marker) => `${marker.line} ${marker.spelling}`),
        [],
        `${source.relative} focuses, parks or inverts a case. State a known defect as a plain test that fails, cite `
          + "its owner in the case file, and record the shipped limitation in packages/repo-targets/contracts/fault-gaps.md."
      )
    }
  })

  it("allows a conditional skip only where one is declared", () => {
    for (const source of sources) {
      if (!caseMarkers(source.relative, source.text).some((marker) => marker.kind === "skip")) continue
      assert.ok(
        allowedSkips.has(source.relative),
        `${source.relative} skips conditionally without a row in allowedSkips. Add one with the condition it `
          + "skips on, or make the case unconditional."
      )
    }
  })

  it("reads every spelling Vitest accepts for a focused, parked, inverted or skipped case", () => {
    const kinds = (text) => caseMarkers("case.test.ts", text).map((marker) => marker.kind)
    for (const text of [
      "it.only(\"x\", fn)",
      "test.todo(\"x\")",
      "describe.only(\"x\", fn)",
      "it.fails(\"x\", fn)",
      "it.concurrent.only(\"x\", fn)",
      "it.concurrent.fails(\"x\", fn)",
      "suite.only(\"x\", fn)",
      "it.effect.only(\"x\", fn)",
      "it[\"only\"](\"x\", fn)",
      "it.only.each([1])(\"x\", fn)",
      "it(\"x\", { only: true }, fn)",
      "it(\"x\", { todo: true }, fn)",
      "it(\"x\", { fails: true }, fn)",
      "describe(\"x\", { \"only\": true }, fn)",
      "import { it as check } from \"vitest\"\ncheck.only(\"x\", fn)"
    ]) {
      assert.deepEqual(kinds(text), ["refused"], text)
    }
    for (const text of [
      "it.skip(\"x\", fn)",
      "describe.sequential.skip(\"x\", fn)",
      "it.skipIf(process.platform === \"win32\")(\"x\", fn)",
      "test.runIf(ok)(\"x\", fn)",
      "it(\"x\", { skip: true }, fn)",
      "it(\"x\", (ctx) => { ctx.skip() })",
      "it(\"x\", (context) => { context.skip(\"no jj\") })"
    ]) {
      assert.deepEqual(kinds(text), ["skip"], text)
    }
    for (const text of [
      "it(\"x\", fn)",
      "describe(\"only the journal\", () => { it(\"todo list\", fn) })",
      "it(\"x\", { timeout: 5_000 }, fn)",
      "const options = { only: true }",
      "// it.only(\"x\", fn)",
      "expect(result.fails).toBe(0)"
    ]) {
      assert.deepEqual(kinds(text), [], text)
    }
  })

  it("keeps every required gate in the matrix, including the ones that are red", () => {
    const byRelative = new Map(sources.map((source) => [source.relative, source.text]))
    for (const [relative_, gate] of requiredGates) {
      const text = byRelative.get(relative_)
      assert.ok(text !== undefined, `${relative_} is a required gate and is not in the matrix any more. ${gate.why}`)
      for (const title of Array.isArray(gate.title) ? gate.title : [gate.title]) {
        assert.ok(
          text.includes(title),
          `${relative_} no longer contains the required test "${title}". ${gate.why}`
        )
      }
    }
  })

  it("keeps every red gate required and its fault-gaps row pointed at its limitation", () => {
    assert.deepEqual(redGateDefects(requiredRedGates, requiredGates, readFileSync(faultGaps, "utf8")), [])
  })

  it("refuses a red gate that is not required, has no fault-gaps row, or does not link its limitation", () => {
    const anchor = "docs/pages/release/known-limitations.md#credential-redaction-in-logs"
    const red = (row) => ({ limitation: { row, anchor } })
    const gates = new Map([["linked.test.ts", {}], ["unlinked.test.ts", {}], ["missing.test.ts", {}]])
    const gaps = [
      "| Case | What is covered | What is not | Cost |",
      `| 22 | The journal. | The terminal, stated in \`${anchor}\`. | M |`,
      "| 25 | Refusals. | The terminal, described here instead. | M |"
    ].join("\n")

    assert.deepEqual(redGateDefects(new Map([["linked.test.ts", red("| 22 |")]]), gates, gaps), [])
    assert.deepEqual(redGateDefects(new Map([["unrequired.test.ts", red("| 22 |")]]), gates, gaps), [
      "unrequired.test.ts is listed as red by design and is not in requiredGates, so nothing checks that the test "
        + "still exists. Add it there as well."
    ])
    assert.deepEqual(redGateDefects(new Map([["missing.test.ts", red("| 99 |")]]), gates, gaps), [
      "packages/repo-targets/contracts/fault-gaps.md has no | 99 | row for missing.test.ts"
    ])
    assert.deepEqual(redGateDefects(new Map([["unlinked.test.ts", red("| 25 |")]]), gates, gaps), [
      "the | 25 | row claims the limitation is recorded on the known-limitations page and does not link to it. "
        + `Link ${anchor}.`
    ])
  })

  it("keeps nightly faults required without an ordinary-CI duplicate", () => {
    const workflow = parseWorkflow(readFileSync(join(root, ".github/workflows/reliability.yml"), "utf8"))
    const job = workflow.jobs["e2e-faults"]
    assert.ok(job, "the nightly reliability matrix must exist")
    assert.equal(job["continue-on-error"], undefined, "fault failures must remain failures")
    for (const step of job.steps) {
      assert.equal(step["continue-on-error"], undefined, "no fault step may hide failure")
    }
    const build = readFileSync(join(root, "PACKAGE.ts"), "utf8")
    assert.ok(!build.includes('id: "e2e-faults"'), "ordinary CI must not run a second fault matrix")
  })

  it("keeps the skip allow-list pointed at files that exist", () => {
    const present = new Set(sources.map((source) => source.relative))
    for (const relative_ of allowedSkips.keys()) {
      assert.ok(present.has(relative_), `the allow-list names ${relative_}, which is not in the matrix any more`)
    }
  })
})

describe("the fault matrix is wired to a gate", () => {
  // release gate B6: `pnpm exec smithers-build test '//e2e:faults'` failed in
  // 262 ms with `Command "vitest" not found`, because the directory that owned
  // every case was not a pnpm workspace member and so had no vitest binary.
  // Eighteen cases existed and had never run under any gate. The cases live in
  // real workspace packages now, which removes that failure mode, but the one
  // it belongs to is a new one: a package can grow a `test/faults` tree and
  // never declare the target that runs it.

  it("declares a faults target in every package that carries fault cases", () => {
    for (const name of faultPackages) {
      const declaration = join(packagesRoot, name, "PACKAGE.ts")
      assert.ok(
        existsSync(declaration),
        `packages/${name} has a test/faults tree and no PACKAGE.ts, so nothing runs its cases`
      )
      const text = readFileSync(declaration, "utf8")
      assert.match(
        text,
        /const faults = Smithers\.FaultSuite\(/,
        `packages/${name} carries fault cases and declares no Smithers.FaultSuite target, so //packages/...:faults `
          + "does not reach them"
      )
      assert.match(
        text,
        /targets: \{[^}]*\bfaults\b/,
        `packages/${name} builds a FaultSuite target and does not export it under the conventional \`faults\` key`
      )
    }
  })

  it("gives every fault package its own serial, coverage-free vitest config", () => {
    for (const name of faultPackages) {
      const config = join(packagesRoot, name, "vitest.faults.config.ts")
      assert.ok(existsSync(config), `packages/${name} declares a faults target and has no vitest.faults.config.ts`)
      const text = readFileSync(config, "utf8")
      assert.match(
        text,
        /fileParallelism: false/,
        `packages/${name}'s fault config runs its cases in parallel; they kill process groups and bind ports`
      )
      // A fault case may be TypeScript or VibeLang; a `.ts`-only glob would drop the latter unseen.
      assert.match(
        text,
        /include: \["test\/faults\/\*\*\/\*\.test\.\{ts,vibe\}"\]/,
        `packages/${name}'s fault config does not select test/faults' .ts and .vibe cases`
      )
    }
  })

  it("keeps the fault cases out of the package's ordinary suite", () => {
    // The two tiers cannot share a machine: a unit suite running beside a case
    // that reaps process groups is racing a reaper it never declared. The
    // ordinary config excludes the tree the fault config selects.
    for (const name of faultPackages) {
      const text = readFileSync(join(packagesRoot, name, "vitest.config.ts"), "utf8")
      assert.match(
        text,
        /exclude: \[\.\.\.configDefaults\.exclude, "test\/faults\/\*\*"\]/,
        `packages/${name}'s ordinary vitest config would also select its fault cases`
      )
    }
  })

  it("selects the whole matrix nightly and retains the release fault gate", () => {
    const command = `pnpm exec smthrs test '//packages/...:faults' --jobs 1 --results-file "$RUNNER_TEMP/smthrs-results/$GITHUB_ACTION.json" --verbose`
    const workflow = parseWorkflow(readFileSync(join(root, ".github", "workflows", "reliability.yml"), "utf8"))
    const runs = Object.values(workflow.jobs).flatMap((job) => job.steps ?? []).flatMap((step) => step.run ? [step.run] : [])
    assert.equal(runs.filter((run) => run === command).length, 1,
      "reliability.yml must select the complete fault matrix once, serially and without known-red allowances")
    // release.yml runs the release gate inventory, which selects it the same way.
    assert.deepEqual(releaseGates.filter((gate) => gate.target.endsWith(":faults")).map(releaseGateCommand),
      ["pnpm exec smthrs test '//packages/...:faults' --jobs 1 --verbose"])
    const ci = parseWorkflow(readFileSync(join(root, ".github/workflows/ci.yml"), "utf8"))
    assert.equal(ci.jobs["e2e-faults"], undefined, "the matrix belongs to nightly reliability")
  })

  it("keeps every fault tree inside a package the workspace typechecks", () => {
    // `//e2e:check` typechecked the old directory against its own tsconfig. The
    // replacement is each package's own `check`, whose test tsconfig covers
    // `test/**` — including `test/faults`. A tree outside `test/` would fall
    // out of that.
    for (const name of faultPackages) {
      const testTsconfig = join(packagesRoot, name, "tsconfig.test.json")
      assert.ok(existsSync(testTsconfig), `packages/${name} has no tsconfig.test.json to typecheck its cases`)
      const parsed = ts.parseConfigFileTextToJson(testTsconfig, readFileSync(testTsconfig, "utf8"))
      assert.equal(parsed.error, undefined, testTsconfig)
      const config = parsed.config
      assert.ok(
        config.include.some((pattern) => pattern === "test/**/*" || pattern === "test/**/*.ts"),
        `packages/${name}'s test tsconfig does not include test/**, so its fault cases are never typechecked`
      )
      assert.ok(statSync(join(packagesRoot, name, "test", "faults")).isDirectory())
    }
  })
})
