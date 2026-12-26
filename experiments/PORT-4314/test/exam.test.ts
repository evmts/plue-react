import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { unifiedDiff } from "../src/diff.ts"
import { buildExam, confirm, type Exam, firstDivergence, itemOf, probesOf } from "../src/exam.ts"
import { applyFix, type Finding, grade, mcnemar, report, type Reviewer, wilson } from "../src/grade.ts"
import { labelOf, readTree, writeCorpus } from "../src/load.ts"
import { BUG_CLASSES } from "../src/mutate.ts"
import { alwaysRevert, differential, nonsense, silent, simulated } from "../src/reviewers.ts"

const sample = readTree(join(import.meta.dirname, "../sample"))
const exam = await buildExam(sample, { seed: 7 })
const bugs = exam.items.filter((item) => exam.answers.get(item.id)!.bug)
const controls = exam.items.filter((item) => !exam.answers.get(item.id)!.bug)
const revertWith = (more: (finding: Finding) => Partial<Finding>): Reviewer => (item) => alwaysRevert(item).map((entry) => ({ ...entry, ...more(entry) }))
const only = (items: Exam["items"]): Exam => ({ ...exam, items })

test("the sample yields every functional class, and look-alike controls", () => {
  const kinds = new Set([...exam.answers.values()].map((answer) => answer.kind))
  for (const kind of BUG_CLASSES) assert.ok(kinds.has(kind), kind)
  assert.ok(controls.length >= 10)
  assert.equal(exam.census.unsoundControls, 0)
})

test("every bug replays its counterexample; no control diverges on its probes", async () => {
  for (const item of bugs) {
    const { witness } = exam.answers.get(item.id)!
    assert.deepEqual(await confirm(item.base, item.head, witness!), witness)
    assert.equal(await confirm(item.base, item.base, witness!), undefined)
  }
  for (const item of controls) assert.equal(await firstDivergence(item.base, item.head, exam.answers.get(item.id)!.probes), undefined)
})

test("a stale caller is shown through the caller, not the changed helper", () => {
  const stale = [...exam.answers.values()].filter((answer) => answer.kind === "cross-file-signature-mismatch")
  assert.ok(stale.length > 0)
  for (const answer of stale) assert.notEqual(answer.witness!.file, answer.file)
})

test("the same seed gives the same exam, and items carry no answer", async () => {
  const again = await buildExam(sample, { seed: 7 })
  assert.deepEqual(again.items, exam.items)
  for (const item of exam.items) assert.deepEqual(Object.keys(item).sort(), ["base", "changed", "diff", "head", "id"])
  const other = await buildExam(sample, { seed: 8, max: 20 })
  assert.notDeepEqual(other.items.map((item) => item.diff), (await buildExam(sample, { seed: 7, max: 20 })).items.map((item) => item.diff))
})

test("indiscriminate reviewers earn no skill, though each finds every line", async () => {
  for (const reviewer of [nonsense, alwaysRevert, silent] as const) assert.ok(report(await grade(exam, reviewer)).skill.value <= 0)
  assert.equal(report(await grade(exam, nonsense)).located.value, 1)
  assert.equal(report(await grade(exam, nonsense)).proven.value, 0)
})

test("a correct fix counts however far its anchor drifted", async () => {
  const drifted = report(await grade(exam, simulated(exam, { seed: 1, hit: 1, alarm: 0, drift: 40 })))
  assert.equal(drifted.proven.value, 1)
  assert.equal(drifted.skill.value, 1)
})

test("fixes that do not restore behaviour are refused", async () => {
  const broken = report(await grade(only(bugs), revertWith(() => ({ suggestionCode: "][" }))))
  assert.equal(broken.proven.value, 0)
  const noop = report(await grade(only(bugs), revertWith((entry) => ({ suggestionCode: `${entry.existingCode} ` }))))
  assert.equal(noop.proven.value, 0)
})

test("a fix that satisfies the counterexample but breaks other inputs is refused", async () => {
  const base = { "a.ts": "export function last(xs: number[]): number {\n  return xs.length\n}\n" }
  const head = { "a.ts": "export function last(xs: number[]): number {\n  return xs.length - 1\n}\n" }
  const { probes } = await probesOf(base, { seed: 1, inputs: 30 })
  const witness = { file: "a.ts", name: "last", args: [{ k: "a", i: [] }], was: "returns 0\narguments after: []", now: "returns -1\narguments after: []" } as const
  const tiny: Exam = {
    items: [itemOf("x", base, head)],
    answers: new Map([["x", { id: "x", bug: true, kind: "off-by-one-boundary", note: "", file: "a.ts", line: 2, witness, probes }]]),
    census: {},
    uncallable: []
  }
  const fix = (suggestionCode: string): Reviewer => () => [
    { path: "a.ts", startLine: 2, endLine: 2, severity: "major", content: "", existingCode: "return xs.length - 1", suggestionCode }
  ]
  assert.equal((await grade(tiny, fix("return 0")))[0].proven, false)
  assert.equal((await grade(tiny, fix("return xs.length")))[0].proven, true)
})

test("claims are replayed: invented results and claims about controls are refused", async () => {
  const claiming = (now: (text: string) => string): Reviewer => (item) => {
    const { witness, file, line } = exam.answers.get(item.id)!
    return witness === undefined ? [] : [{ path: file, startLine: line, endLine: line, severity: "major", content: "", witness: { ...witness, now: now(witness.now) } }]
  }
  assert.equal(report(await grade(only(bugs), claiming((text) => text))).proven.value, 1)
  assert.equal(report(await grade(only(bugs), claiming((text) => `${text}!`))).proven.value, 0)
  const borrowed = exam.answers.get(bugs[0].id)!.witness!
  const rows = await grade(only(controls), (item) => [{ path: item.changed[0], startLine: 1, endLine: 1, severity: "major", content: "", witness: borrowed }])
  assert.ok(rows.every((row) => row.flagged && !row.proven))
})

test("running both versions finds unlabelled bugs with inputs of its own", async () => {
  const result = report(await grade(exam, differential(12345)))
  assert.ok(result.proven.value >= 0.9)
  assert.equal(result.falseAlarms.value, 0)
})

test("a change that never terminates is reported, not waited for", async () => {
  const base = { "a.ts": "export function count(n: number): number {\n  let i = 0\n  while (i < 3) i += 1\n  return i + n\n}\n" }
  const head = { "a.ts": base["a.ts"].replace("i += 1", "i += 0") }
  const { probes } = await probesOf(base, { seed: 1, inputs: 5 })
  assert.match((await firstDivergence(base, head, probes))!.now, /never finishes/)
})

test("random and clock reads are repeatable, so they never look like a change", async () => {
  const base = { "a.ts": "export function stamp(n: number): string {\n  return `${Date.now()}-${Math.random()}-${new Date().getTime()}-${n}`\n}\n" }
  const { probes } = await probesOf(base, { seed: 1, inputs: 10 })
  assert.equal(probes.length, 1)
  assert.equal(await firstDivergence(base, { "a.ts": base["a.ts"].replace("stamp(n", "stamp( n") }, probes), undefined)
})

test("functions whose inputs cannot be built are listed, not guessed", async () => {
  const { probes, uncallable } = await probesOf(
    { "a.ts": "import { x } from \"elsewhere\"\nexport function f(a: any): any { return a }\nexport function g(n: number): number { return x(n) }\n" },
    { seed: 1, inputs: 5 }
  )
  assert.equal(probes.length, 0)
  assert.equal(uncallable.length, 2)
})

test("diffs apply: replaying each hunk on base gives head", () => {
  const apply = (before: string, diff: string): string => {
    const old = before.split("\n")
    const out: string[] = []
    let at = 0
    for (const row of diff.split("\n").slice(2, -1)) {
      const hunk = /^@@ -(\d+)/.exec(row)
      if (hunk) while (at < Number(hunk[1]) - 1) out.push(old[at++])
      else if (row.startsWith("+")) out.push(row.slice(1))
      else {
        assert.equal(old[at], row.slice(1))
        if (row.startsWith(" ")) out.push(old[at])
        at += 1
      }
    }
    return [...out, ...old.slice(at)].join("\n")
  }
  for (const item of exam.items) for (const path of item.changed) assert.equal(apply(item.base[path], unifiedDiff(path, item.base[path], item.head[path])), item.head[path])
  const a = Array.from({ length: 40 }, (_, i) => `l${i}`)
  const b = a.toSpliced(35, 1).toSpliced(3, 1, "x", "y")
  assert.equal(apply(`${a.join("\n")}\n`, unifiedDiff("f", `${a.join("\n")}\n`, `${b.join("\n")}\n`)), `${b.join("\n")}\n`)
})

test("ambiguous code is patched at the occurrence nearest the anchor", () => {
  const item = itemOf("x", { "a.ts": "a\nb\n" }, { "a.ts": "k\nz\nz\nk\n" })
  const at = (startLine: number) => applyFix(item, { path: "a.ts", startLine, endLine: startLine, severity: "info", content: "", existingCode: "k", suggestionCode: "K" })
  assert.equal(at(1), "K\nz\nz\nk\n")
  assert.equal(at(4), "k\nz\nz\nK\n")
})

test("statistics match hand-checked values", () => {
  assert.ok(Math.abs(wilson(5, 10).low - 0.2366) < 1e-3)
  assert.ok(Math.abs(wilson(5, 10).high - 0.7634) < 1e-3)
  assert.ok(Math.abs(mcnemar(1, 9) - 0.021484375) < 1e-12)
  assert.equal(mcnemar(3, 3), 1)
  assert.equal(mcnemar(0, 0), 1)
})

test("an exported exam loads through the package's own corpus reader", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "exam-export-"))
  writeCorpus(exam, directory)
  let labels: typeof import("../../../.smithers/flows/review/seeded-bugs/labels.ts")
  try {
    labels = await import("../../../.smithers/flows/review/seeded-bugs/labels.ts")
  } catch {
    return t.skip("the package's dependencies are not installed")
  }
  const loaded = labels.loadCorpus(directory)
  assert.equal(loaded.length, exam.items.length)
  assert.deepEqual(loaded, loaded.map((label) => labelOf(exam.answers.get(label.fixture)!)))
})
