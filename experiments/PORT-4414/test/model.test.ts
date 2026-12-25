/**
 * The workspace against Node's own file system, reached through Effect's Node
 * adapter: the same random operations on both must give the same answers, the
 * same error tags and the same tree. The oracle shares no code with the tree.
 */
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem"
import * as Cause from "effect/Cause"
import * as Effect from "effect/Effect"
import * as Exit from "effect/Exit"
import * as FileSystem from "effect/FileSystem"
import { systemError } from "effect/PlatformError"
import * as Stream from "effect/Stream"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { prng } from "../bench/app/project.ts"
import * as Draft from "../src/Draft.ts"
import * as Store from "../src/Store.ts"
import { fileSystem } from "../src/Volume.ts"
import * as Workspace from "../src/Workspace.ts"
import { open } from "./support.ts"

const names = ["a", "b", "c", "dir", "dir/a", "dir/b", "dir/sub", "dir/sub/a", "link", "link/a", "x", "x/y", "x/y/z"]

/** One random operation, as the same effect over whichever `FileSystem` it is given and that volume's root. */
const operation = (next: () => number) => {
  const pick = () => names[next() % names.length]!
  const [from, to] = [pick(), pick()]
  const bytes = new Uint8Array(next() % 40 === 0 ? 300_000 : next() % 50).map(() => next() & 0xff)
  const flags = ["w", "w", "w", "a", "a", "wx", "r+"] as const
  const flag = flags[next() % flags.length]!
  const bounds = { offset: next() % 30, bytesToRead: next() % 30, chunkSize: 1 + next() % 9 }
  const recursive = next() % 2 === 0
  const force = next() % 2 === 0
  const mode = [0o644, 0o600, 0o755][next() % 3]!
  const length = next() % 40
  type Case = readonly [string, (fs: FileSystem.FileSystem, at: (name: string) => string) => Effect.Effect<unknown, unknown>]
  const cases: ReadonlyArray<Case> = [
    [`write ${from} ${flag} ${bytes.length}`, (fs, at) => fs.writeFile(at(from), bytes, { flag })],
    [`write ${to} ${bytes.length}`, (fs, at) => fs.writeFile(at(to), bytes)],
    [`mkdir ${from} ${recursive}`, (fs, at) => Effect.asVoid(fs.makeDirectory(at(from), { recursive }))],
    [`mkdir ${to} true`, (fs, at) => Effect.asVoid(fs.makeDirectory(at(to), { recursive: true }))],
    [`rename ${from} ${to}`, (fs, at) => fs.rename(at(from), at(to))],
    [`remove ${from} ${recursive} ${force}`, (fs, at) => fs.remove(at(from), { recursive, force })],
    [`link ${from} -> ${to}`, (fs, at) => fs.symlink(to.includes("/") ? "a" : to, at(from))],
    // libuv deletes the destination when the source turns out to be a directory; that quirk is not copied.
    [`copyFile ${from} ${to}`, (fs, at) =>
      Effect.flatMap(fs.stat(at(from)), (info) =>
        info.type === "Directory" ? Effect.void : fs.copyFile(at(from), at(to)))],
    [`chmod ${from}`, (fs, at) => fs.chmod(at(from), mode)],
    [`truncate ${from} ${length}`, (fs, at) => fs.truncate(at(from), length)],
    [`read ${from}`, (fs, at) => Effect.map(fs.readFile(at(from)), (read) => Buffer.from(read).toString("hex"))],
    [`stream ${from}`, (fs, at) =>
      Effect.map(Stream.runCollect(fs.stream(at(from), bounds)), (chunks) => Buffer.concat(chunks).toString("hex"))],
    [`list ${from}`, (fs, at) => Effect.map(fs.readDirectory(at(from)), (list) => [...list].sort())],
    [`readlink ${from}`, (fs, at) => fs.readLink(at(from))],
    [`exists ${from}`, (fs, at) => fs.exists(at(from))]
  ]
  return cases[next() % cases.length]!
}

/**
 * Node's file system with a `remove` that deletes nothing: it answers as
 * Node's `rm` does, and moves what it would have deleted out of the tree.
 */
const setAside = (fs: FileSystem.FileSystem): FileSystem.FileSystem => {
  const aside = mkdtempSync(join(process.env.PORT_4414_SCRATCH!, "aside-"))
  let count = 0
  return {
    ...fs,
    remove: (path, options) =>
      fs.lstat(path).pipe(
        Effect.flatMap((info) =>
          info.type === "Directory" && options?.recursive !== true
            // Node refuses with ERR_FS_EISDIR, which its adapter has no tag for.
            ? Effect.fail(systemError({ _tag: "Unknown", module: "FileSystem", method: "remove", pathOrDescriptor: path }))
            : fs.rename(path, join(aside, String(count++)))
        ),
        Effect.catch((error) =>
          options?.force === true && error.reason._tag === "NotFound" ? Effect.void : Effect.fail(error))
      )
  }
}

const outcome = (exit: Exit.Exit<unknown, unknown>, root: string): unknown => {
  if (Exit.isSuccess(exit)) return { ok: exit.value }
  const error = Cause.squash(exit.cause) as { readonly reason?: { readonly _tag: string } }
  if (error.reason === undefined) throw new Error(`a defect: ${root} ${Cause.pretty(exit.cause)}`)
  return { error: error.reason._tag }
}

/** Every path with its kind, mode, size, target and bytes. */
const dump = (fs: FileSystem.FileSystem, root: string) =>
  Effect.gen(function*() {
    const found: Record<string, unknown> = {}
    const walk = (path: string): Effect.Effect<void, unknown> =>
      Effect.gen(function*() {
        for (const name of [...(yield* fs.readDirectory(path))].sort()) {
          const at = join(path, name)
          const info = yield* fs.lstat(at)
          const key = at.slice(root.length)
          if (info.type === "Directory") {
            found[key] = [info.type, info.mode]
            yield* walk(at)
          } else if (info.type === "SymbolicLink") found[key] = [info.type, yield* fs.readLink(at)]
          else found[key] = [info.type, info.mode, Number(info.size), Buffer.from(yield* fs.readFile(at)).toString("hex")]
        }
      })
    yield* walk(root === "" ? "/" : root)
    return found
  })

/** Compares two trees, naming the paths that differ and what ran since they last agreed. */
const sameTree = (mine: Record<string, unknown>, theirs: Record<string, unknown>, where: string, trail: ReadonlyArray<string> = []) => {
  const paths = [...new Set([...Object.keys(mine), ...Object.keys(theirs)])]
  const different = paths.filter((path) => JSON.stringify(mine[path]) !== JSON.stringify(theirs[path]))
  assert.deepEqual(
    different.map((path) => `${path}: ${JSON.stringify(mine[path])?.slice(0, 80)} is not ${JSON.stringify(theirs[path])?.slice(0, 80)}`),
    [],
    `${where} after ${trail.join("; ")}`
  )
}

const seeds = Number(process.env.SEEDS ?? 60)
const length = Number(process.env.OPERATIONS ?? 120)

/** Plays `seeds` random runs on both; `tamper` breaks the draft on purpose, to show this comparison notices. */
const play = async (seeds: number, tamper: (draft: Draft.Draft) => Draft.Draft = (draft) => draft) => {
  process.umask(0o022)
  let compared = 0
  let refused = 0
  await Effect.runPromise(Effect.scoped(Effect.gen(function*() {
    const real = setAside(yield* FileSystem.FileSystem)
    for (let seed = 0; seed < seeds; seed++) {
      const next = prng(seed + 1)
      const sql = yield* open
      const store = yield* Store.make(sql)
      const root = mkdtempSync(join(process.env.PORT_4414_SCRATCH!, "model-"))
      const history: Array<readonly [number, Record<string, unknown>]> = []
      let base = 0
      let draft = tamper(Draft.make(store.at(0)))
      let trail: Array<string> = []
      for (let i = 0; i < length; i++) {
        const [label, run] = operation(next)
        const here = fileSystem(draft)
        const mine = outcome(yield* Effect.exit(run(here, (name) => `/${name}`)), label)
        const theirs = outcome(yield* Effect.exit(run(real, (name) => join(root, name))), label)
        assert.deepEqual(mine, theirs, `seed ${seed}, operation ${i}: ${label}`)
        compared++
        if ("ok" in (theirs as object)) trail.push(label)
        if ("error" in (theirs as object)) refused++
        if (next() % 10 === 0) {
          // Commit, start a new draft on what was stored, and compare the whole tree.
          const commit = yield* store.commit(
            { base, changes: draft.changes, observed: draft.observed },
            { key: `${i}`, label, result: "null" }
          )
          base = commit.seq
          draft = tamper(Draft.make(store.at(base)))
          const tree = yield* dump(real, root)
          sameTree(yield* dump(fileSystem(draft), ""), tree, `seed ${seed}, commit ${base}`, trail)
          trail = [Object.entries(tree).map(([path, value]) => `${path}=${JSON.stringify(value).slice(0, 40)}`).join(" ") + " |"]
          history.push([base, tree])
        }
      }
      // Every earlier tree is still readable, and a rewind makes it the current one again.
      for (const [seq, tree] of history) {
        sameTree(yield* dump(fileSystem(Draft.make(store.at(seq))), ""), tree, `seed ${seed}, history ${seq}`)
      }
      if (history.length > 1) {
        const [seq, tree] = history[Math.floor(history.length / 2)]!
        const commit = yield* store.rewind(seq, { key: "rewind", label: "rewind", result: "null" })
        sameTree(yield* dump(fileSystem(Draft.make(store.at(commit.seq))), ""), tree, `seed ${seed}, rewind`)
        yield* store.prune(commit.seq)
        sameTree(yield* dump(fileSystem(Draft.make(store.at(commit.seq))), ""), tree, `seed ${seed}, prune`)
      }
      const [check] = yield* sql<Record<string, string>>`PRAGMA integrity_check`
      assert.equal(Object.values(check!)[0], "ok")
    }
  })).pipe(Effect.provide(NodeFileSystem.layer)) as Effect.Effect<void>)
  return { compared, refused }
}

test(`a draft, its commits and its history match Node's file system over ${seeds} random runs`, async () => {
  const { compared, refused } = await play(seeds)
  console.log(`compared ${compared} operations, ${refused} of them refusals`)
  assert.ok(refused > compared / 10, "the runs must exercise refusals")
})

const broken: Readonly<Record<string, (draft: Draft.Draft) => Partial<Draft.Draft>>> = {
  "an append that overwrites": (draft) => ({ write: (path, bytes, _, mode) => draft.write(path, bytes, "w", mode) }),
  "a rename that copies": (draft) => ({ rename: (from, to) => draft.copy(from, to, true) }),
  "a lost last byte": (draft) => ({ write: (path, bytes, flag, mode) => draft.write(path, bytes.slice(0, -1), flag, mode) }),
  "a removal that never lands": (draft) => ({ remove: () => Effect.void })
}
for (const [name, change] of Object.entries(broken)) {
  test(`negative control: the comparison catches ${name}`, () =>
    assert.rejects(
      play(20, (draft) => Object.assign(Object.create(draft), change(draft))),
      { code: "ERR_ASSERTION" }
    ))
}
