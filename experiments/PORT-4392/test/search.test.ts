import assert from "node:assert/strict"
import * as fs from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { Conformance, effect, NativeSearch, PortableSearch, type SearchService, type Services } from "../src/base.ts"
import * as FastPortableSearch from "../src/FastPortableSearch.ts"
import * as IndexedSearch from "../src/IndexedSearch.ts"
import { grep, scratch, services, settle, write } from "./support.ts"

const { Effect } = effect
const original = PortableSearch.make(services)
const SEEDS = 60

const divergences = async (subject: SearchService, seeds = SEEDS): Promise<number> => {
  let found = 0
  for (let seed = 1; seed <= seeds; seed++) {
    const plan = Conformance.plan({ seed, root: scratch(`seed-${seed}`), files: 14, calls: 16 })
    await Effect.runPromise(Effect.provide(Conformance.materialize(plan), services))
    // Twice: once while the index learns the tree, once from what it learned.
    for (let pass = 0; pass < 2; pass++) {
      const report = await Effect.runPromise(Conformance.compare({ plan, subject, reference: original }))
      if (process.env["SHOW"] !== undefined && report.length > 0) console.error(Conformance.report(report.slice(0, 1)))
      found += report.length
    }
  }
  return found
}

test("std's own conformance kit finds no divergence in the improved peer", async () => {
  assert.equal(await divergences(FastPortableSearch.make(services)), 0)
})
test("std's own conformance kit finds no divergence in the indexed peer", async () => {
  assert.equal(await divergences(IndexedSearch.make(services)), 0)
})

test("negative control: the same comparison catches a peer that loses one file", async () => {
  const honest = IndexedSearch.make(services)
  const lossy: SearchService = {
    ...honest,
    grep: (input) => Effect.map(honest.grep(input), (output) => ({ ...output, matches: output.matches.slice(1) }))
  }
  assert.ok(await divergences(lossy, 4) > 0)
})

const edges = {
  "crlf.txt": "needle\r\nplain\r\n\r\n",
  "carriage.txt": "a\rneedle\nneedle\rneedle\r\nend\r",
  "tail.txt": "needle",
  "empty.txt": "",
  "newlines.txt": "\n\n\n",
  "binary.bin": Uint8Array.from([110, 101, 101, 100, 108, 101, 0, 10]),
  "invalid.txt": Uint8Array.from([0xff, 110, 101, 101, 100, 108, 101, 0xc3, 10, 0xe2, 0x84]),
  "mark.txt": "\ufeffneedle first\n",
  "kelvin.txt": "needle in \u212aelvin, long \u017fhort\n",
  "long.txt": `${"é😀x".repeat(400)}needle${"y".repeat(900)}\n`,
  "many.txt": "needle\n".repeat(260),
  "logs/.gitignore": "*.log\n!keep.log\n",
  "logs/a.log": "needle\n",
  "logs/keep.log": "needle\n",
  ".hidden/a.txt": "needle\n",
  "node_modules/a.txt": "needle\n",
  "deep/a/b/c.ts": "export function outer() {\n  const x = 1\n  // needle\n  return x\n}\n"
}
const calls: ReadonlyArray<Record<string, unknown> & { readonly pattern: string }> = [
  { pattern: "needle" },
  { pattern: "needle", context: 2 },
  { pattern: "needle", limit: 3, afterContext: 1 },
  { pattern: "needle", limit: 0 },
  { pattern: "needle", maxCount: 2, context: 1 },
  { pattern: "NEEDLE", ignoreCase: true, hidden: true, noIgnore: true },
  { pattern: "needle", filesWithMatches: true, limit: 2 },
  { pattern: "kelvin", ignoreCase: true },
  { pattern: "short", smartCase: true },
  { pattern: "^$" },
  { pattern: "^needle$" },
  { pattern: "[a-z]+" },
  { pattern: "ne|zz" },
  { pattern: "needle(", fixedStrings: true },
  { pattern: "a.b(c)" },
  { pattern: "needle", globs: ["*.log"] },
  { pattern: "needle", globs: ["!deep", "!*.txt"] },
  { pattern: "needle", globs: ["missing/**"] },
  { pattern: "nothing holds this" },
  { pattern: "(" }
]

test("agrees with the original on files and options the kit does not generate", async () => {
  const root = scratch("edges")
  write(root, edges)
  fs.symlinkSync(join(root, "tail.txt"), join(root, "link.txt"))
  fs.symlinkSync(join(root, "deep"), join(root, "linked"))
  fs.symlinkSync(join(root, "gone"), join(root, "dangling"))
  const below = ["deep", "logs", "tail.txt", "binary.bin", "absent"].map((name) => join(root, name))
  const roots = [root, `${root}/`, ...below]
  const peers = [FastPortableSearch.make(services), IndexedSearch.make(services)]
  for (const from of roots) {
    for (const call of calls) {
      const expected = await grep(original, { ...call, root: from })
      for (const [at, peer] of peers.entries()) {
        for (let pass = 0; pass < 2; pass++) {
          const answer = await grep(peer, { ...call, root: from })
          assert.deepEqual(answer, expected, `peer ${at} ${from} ${JSON.stringify(call)}`)
        }
      }
    }
  }
})

test("agrees with ripgrep's own peer", async (context) => {
  const spawner = services as Parameters<typeof NativeSearch.make>[0]
  const root = scratch("native")
  write(root, { "a.ts": "needle\nb\n", "b/c.ts": "x\nneedle\n" })
  const native = await grep(NativeSearch.make(spawner), { pattern: "needle", root })
  if ("refused" in native) return context.skip("rg is not installed")
  assert.deepEqual(await grep(IndexedSearch.make(services), { pattern: "needle", root }), native)
})

test("a warm index sees every change made behind its back", async () => {
  const root = scratch("fresh")
  write(root, { "a.txt": "alpha one\n", "b.txt": "alpha two\n", "sub/c.txt": "beta\n", "sub/d.txt": "beta\n" })
  // A whole second, because `utimes` cannot restore a finer time exactly.
  const second = 1_700_000_000
  fs.utimesSync(join(root, "a.txt"), second, second)
  const index = IndexedSearch.makeIndex(services)
  const search = IndexedSearch.make(services, index)
  const files = async (pattern: string) => {
    const answer = await grep(search, { pattern, root })
    assert.deepEqual(answer, await grep(original, { pattern, root }))
    return "refused" in answer ? [] : answer.matches.map((match) => match.file.slice(root.length + 1))
  }
  await settle()
  assert.deepEqual(await files("alpha"), ["a.txt", "b.txt"])
  assert.deepEqual(await files("alpha"), ["a.txt", "b.txt"])
  const signed = index.counters.signed
  await files("alpha")
  assert.equal(index.counters.signed, signed, "an unchanged tree is not read again")

  // The same length and the same mtime: only the change time gives it away.
  const before = fs.statSync(join(root, "a.txt"))
  fs.writeFileSync(join(root, "a.txt"), "gamma one\n")
  fs.utimesSync(join(root, "a.txt"), second, second)
  const after = fs.statSync(join(root, "a.txt"))
  assert.deepEqual([after.size, after.mtimeMs, after.ino], [before.size, before.mtimeMs, before.ino])
  assert.deepEqual(await files("gamma"), ["a.txt"])
  assert.deepEqual(await files("alpha"), ["b.txt"])
  // Two writes within one clock tick.
  for (let round = 0; round < 40; round++) {
    fs.writeFileSync(join(root, "b.txt"), `tick${round % 10} x\n`)
    assert.deepEqual(await files(`tick${round % 10} x`), ["b.txt"])
  }
  fs.renameSync(join(root, "sub"), join(root, "moved"))
  assert.deepEqual(await files("beta"), ["moved/c.txt", "moved/d.txt"])
  write(root, { "moved/.gitignore": "c.txt\n" })
  assert.deepEqual(await files("beta"), ["moved/d.txt"])
  write(root, { ".gitignore": "moved/\n" })
  assert.deepEqual(await files("beta"), [])
  fs.writeFileSync(join(root, ".gitignore"), "\n")
  assert.deepEqual(await files("beta"), ["moved/d.txt"])
  fs.unlinkSync(join(root, "moved/d.txt"))
  assert.deepEqual(await files("beta"), [])
})

test("a saved index is used when whole and dropped when damaged", async () => {
  const root = scratch("saved")
  write(root, { "a.txt": "alpha\n", "b/c.txt": "alpha beta\n" })
  await settle()
  const target = join(scratch("store"), "index.bin")
  const first = IndexedSearch.makeIndex(services)
  const expected = await grep(IndexedSearch.make(services, first), { pattern: "alpha", root })
  first.save(target)

  const second = IndexedSearch.makeIndex(services)
  assert.equal(second.load(target), true)
  // Changed while no process was watching.
  fs.writeFileSync(join(root, "a.txt"), "delta\n")
  await settle()
  const after = await grep(IndexedSearch.make(services, second), { pattern: "alpha|delta", root })
  assert.deepEqual(after, await grep(original, { pattern: "alpha|delta", root }))
  assert.equal(second.counters.signed, 1, "only the changed file is read")

  const bytes = fs.readFileSync(target)
  const torn = [bytes.subarray(0, bytes.length - 9), Buffer.concat([bytes]).fill(1, 40, 41), Buffer.alloc(0)]
  for (const damaged of torn) {
    const torn = join(scratch("torn"), "index.bin")
    fs.writeFileSync(torn, damaged)
    const third = IndexedSearch.makeIndex(services)
    assert.equal(third.load(torn), false)
    fs.writeFileSync(join(root, "a.txt"), "alpha\n")
    assert.deepEqual(await grep(IndexedSearch.make(services, third), { pattern: "alpha", root }), expected)
  }
})

test("a file the host's filesystem refuses to read never reaches an answer", async () => {
  const root = scratch("guarded")
  write(root, { "open.txt": "needle open\n", "secret.env": "needle secret\n" })
  const { Context, FileSystem, PlatformError } = effect
  const raw = Context.get(services, FileSystem.FileSystem)
  const guarded = Context.add(services, FileSystem.FileSystem, {
    ...raw,
    readFile: (path: string) =>
      path.endsWith(".env")
        ? Effect.fail(PlatformError.systemError({ _tag: "PermissionDenied", module: "FileSystem", method: "readFile" }))
        : raw.readFile(path)
  }) as Services
  const answer = await grep(IndexedSearch.make(guarded), { pattern: "needle", root })
  assert.ok(!("refused" in answer))
  assert.deepEqual(answer.matches.map((match) => match.text), ["needle open"])
})

test("a caller's deadline stops the first look at a tree", async () => {
  const root = scratch("deadline")
  for (let at = 0; at < 300; at++) write(root, { [`f${at}.txt`]: `${"lorem ipsum ".repeat(9_000)}${at}\n` })
  const search = IndexedSearch.make(services)
  const input = {
    pattern: "zebra",
    root,
    fixedStrings: false,
    ignoreCase: false,
    smartCase: false,
    globs: [],
    beforeContext: 0,
    afterContext: 0,
    filesWithMatches: false,
    hidden: false,
    symbols: false,
    limit: 5
  }
  const stopped = await Effect.runPromise(search.grep(input).pipe(Effect.timeoutOption(30)))
  assert.equal(stopped._tag, "None")
  const call = { pattern: "zebra", root }
  assert.deepEqual(await grep(search, call), await grep(FastPortableSearch.make(services), call))
})
