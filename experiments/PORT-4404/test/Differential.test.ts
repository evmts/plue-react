/** Against real jj: the published `flows_jj.wasm` and this experiment are given the same edits and must agree. */
import * as BrowserJj from "@smthrs/jj/browser/BrowserJj"
import * as Effect from "effect/Effect"
import * as fc from "fast-check"
import * as fs from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { engine, overlay } from "../bench/WasmOnNode.ts"
import { differing, fresh, open, put, refusal, run, tree } from "./support.ts"

/** How many edit histories to compare; each publishes a dozen flushed operations. */
const RUNS = Number(process.env.RUNS ?? 15)
const wasm = engine()
const real = (root: string) => {
  const state = join(root, ".flows/wasm")
  fs.mkdirSync(join(state, "links"), { recursive: true })
  fs.writeFileSync(join(state, ".smithers-modes"), "")
  return BrowserJj.make({ fs: overlay(root, state), wasm, root: "/repo" })
}
/** The overlay's extra file is the comparator's own business. */
const without = (text: string): string =>
  text.replace(/^A \.smithers-modes\n/m, "").replace(/diff --git a\/\.smithers-modes[^]*?(?=^diff --git|$(?![^]))/m, "")

const path = fc.constantFrom("a", "b.txt", "d/a", "d/e/f", "d/e", "g/x.log", "g/y", ".gitignore", "é", "g/.gitignore")
const line = fc.constantFrom("one", "two", "three", "x", "", "*.log", "d/e", "/g/y", "!x.log")
const content = fc.tuple(fc.array(line, { maxLength: 12 }), fc.boolean(), fc.constantFrom("", "", "", "\0")).map(
  ([lines, ended, tail]) => lines.join("\n") + (ended && lines.length > 0 ? "\n" : "") + tail
)
interface Edit {
  readonly kind: "write" | "delete"
  readonly path: string
  readonly content?: string
}
const edit: fc.Arbitrary<Edit> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("write" as const), path, content }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant("delete" as const), path }) }
)
const history = fc.array(fc.array(edit, { minLength: 1, maxLength: 5 }), { minLength: 2, maxLength: 4 })
const clear = (root: string, target: string): void => {
  const file = join(root, target), stats = fs.lstatSync(file, { throwIfNoEntry: false })
  if (stats?.isDirectory()) {
    for (const name of fs.readdirSync(file)) clear(root, `${target}/${name}`)
    fs.rmdirSync(file)
  } else if (stats !== undefined) fs.unlinkSync(file)
}
const change = (root: string, step: Edit): void => {
  for (let at = step.path.indexOf("/"); at > 0; at = step.path.indexOf("/", at + 1)) {
    const parent = join(root, step.path.slice(0, at))
    if (fs.lstatSync(parent, { throwIfNoEntry: false })?.isFile()) fs.unlinkSync(parent)
  }
  if (fs.lstatSync(join(root, step.path), { throwIfNoEntry: false }) !== undefined) clear(root, step.path)
  if (step.content !== undefined) put(root, step.path, step.content)
}

const codeOf = (failure: object): unknown => "code" in failure ? failure.code : failure

/** What a diff says apart from object ids and the choice between equally short edits. */
const outline = (diff: string): string => diff.replace(/^(?:index .*|@@.*|[-+ ](?!\+\+ |-- ).*)\n/gm, "")
/**
 * How many of a restored snapshot's paths the checkout does not hold. A file that only appears is not one of them: it
 * was ignored, and the restored rules no longer say so.
 */
const unrestored = (diff: string): number =>
  diff.split(/^(?=diff --git )/m).filter((block) => block !== "" && !block.includes("\nnew file mode")).length
/** Applies a diff strictly: every context and removed line must be where the hunk says. */
const applied = (from: ReadonlyMap<string, string>, diff: string): Map<string, string> => {
  const files = new Map(from)
  for (const block of diff.split(/^(?=diff --git )/m).filter((text) => text !== "")) {
    const [head, ...hunks] = block.split(/^(?=@@ )/m) as [string, ...Array<string>]
    // jj may quote the one name here that is not ASCII.
    const [, name] = /^diff --git "?a\/(.*?)"? "?b\//.exec(head.replaceAll("\\303\\251", "é"))!
    const old = (from.get(name!) ?? "").match(/[^\n]*\n|[^\n]+$/g) ?? [], out: Array<string> = []
    let at = 0
    for (const hunk of hunks) {
      const [, start, count] = /^@@ -(\d+),(\d+) /.exec(hunk)!
      const begin = Number(start) - (count === "0" ? 0 : 1)
      out.push(...old.slice(at, begin))
      at = begin
      const lines = hunk.split("\n").slice(1, -1)
      for (const [index, text] of lines.entries()) {
        if (text.startsWith("\\")) continue
        const line = text.slice(1) + (lines[index + 1]?.startsWith("\\") ? "" : "\n")
        if (text[0] !== "+" && old[at++] !== line) throw new Error(`${name}: a line is not where the hunk says`)
        if (text[0] !== "-") out.push(line)
      }
    }
    files.delete(name!)
    if (!head.includes("\ndeleted file")) files.set(name!, [...out, ...old.slice(at)].join(""))
  }
  return files
}
/** The captured files and their text, by way of a new workspace that holds just them. */
const captured = async (ours: ReturnType<typeof open>, revision: string): Promise<Map<string, string>> => {
  const lane = join(fresh("captured"), "lane")
  await run(ours.workspaceAdd(lane, lane, revision))
  return new Map(Object.keys(tree(lane)).sort().map((name) => [name, fs.readFileSync(join(lane, name), "latin1")]))
}

it("agrees with jj on what is captured, what changed and what a restore leaves", async () => {
  let compared = 0, restored = 0, silent = 0
  await fc.assert(
    fc.asyncProperty(history, async (rounds) => {
      const [here, there] = [fresh("ours"), fresh("theirs")], ours = open(here), theirs = real(there)
      const points: Array<readonly [string, string]> = []
      for (const edits of rounds) {
        for (const step of edits) {
          change(here, step)
          change(there, step)
        }
        points.push([(await run(ours.snapshot())).commitId, (await run(theirs.snapshot())).commitId])
        const strip = (status: string): string => without(status).split("\n").slice(0, -2).join("\n")
        expect(strip(await run(ours.status())).replace("The working copy has no changes.", "Working copy changes:"))
          .toBe(strip(await run(theirs.status())))
      }
      for (const [mine, other] of points) {
        const [diff, reference] = [await run(ours.diff(mine, "@")), without(await run(theirs.diff(other, "@")))]
        expect(outline(diff)).toBe(outline(reference))
        if (diff.includes("Binary files")) continue
        const [before, after] = [await captured(ours, mine), await captured(ours, points.at(-1)![0])]
        expect([...applied(before, diff)].sort()).toEqual([...after])
        expect([...applied(before, reference)].sort()).toEqual([...after])
        compared++
      }
      for (const [mine, other] of [points[0]!, points.at(-1)!]) {
        const refused = await Effect.runPromise(
          Effect.match(ours.restore(mine), { onFailure: (failure) => codeOf(failure), onSuccess: () => undefined })
        )
        await run(theirs.restore(other))
        const [left, tleft] = [await run(ours.diff(mine, "@")), without(await run(theirs.diff(other, "@")))]
        if (unrestored(tleft) > 0) {
          // jj said yes and left paths out, because something it does not track stood there. Here that is either
          // done in full or refused.
          silent++
          if (refused === undefined) expect(unrestored(left)).toBe(0)
          else expect(refused).toBe("conflict")
          return
        }
        expect([refused, unrestored(left)]).toEqual([undefined, 0])
        expect(outline(left)).toBe(outline(tleft))
        expect(differing(tree(here), tree(there))).toEqual([])
        restored++
      }
    }),
    { numRuns: RUNS, seed: 4404 }
  )
  console.log({ compared, restored, silent })
  expect(Math.min(compared, restored)).toBeGreaterThan(RUNS / 2)
}, 60_000 + RUNS * 6000)

it("refuses the same revisions with the same codes", async () => {
  const [here, there] = [fresh("ours"), fresh("theirs")], ours = open(here), theirs = real(there)
  put(here, "a", "1")
  put(there, "a", "1")
  const point = await run(ours.snapshot())
  await run(theirs.snapshot())
  for (const revision of ["", "nope", "0123456789abcdef", "--help", "all()", "kkkkkkkkkkkk", "@--", "main"]) {
    const [mine, other] = [await refusal(ours.restore(revision)), await refusal(theirs.restore(revision))]
    expect([revision, codeOf(mine)]).toEqual([revision, codeOf(other)])
  }
  expect(codeOf(await refusal(ours.opRestore("ff")))).toBe(codeOf(await refusal(theirs.opRestore!("ff"))))
  for (const root of ["zzzzzzzzzzzz", "000000000000"]) expect(await run(ours.diff(root, "@"))).toContain("+1")
  expect(await run(ours.diff(point.changeId, "@"))).toBe("")
  expect(await run(ours.diff(point.commitId.slice(0, 8), "@"))).toBe("")
})
