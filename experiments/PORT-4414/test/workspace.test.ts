/** What the store promises beyond a file system: isolation, one landing per key, fencing, history. */
import * as Deferred from "effect/Deferred"
import * as Effect from "effect/Effect"
import * as Fiber from "effect/Fiber"
import type * as FileSystem from "effect/FileSystem"
import * as Path from "effect/Path"
import type { SqlClient } from "effect/sql/SqlClient"
import * as Stream from "effect/Stream"
import { Bash } from "just-bash"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { test } from "node:test"
import { bashFileSystem } from "../src/bash.ts"
import * as Draft from "../src/Draft.ts"
import * as Store from "../src/Store.ts"
import { fileSystem } from "../src/Volume.ts"
import * as Workspace from "../src/Workspace.ts"
import { open } from "./support.ts"

const check = (name: string, body: (sql: SqlClient, workspace: Workspace.Service) => Effect.Effect<void, unknown>) =>
  test(name, () =>
    Effect.runPromise(Effect.gen(function*() {
      const sql = yield* open
      yield* body(sql, yield* Workspace.make(sql))
    }).pipe(Effect.scoped, Effect.provide(Path.layer)) as Effect.Effect<void>))

const encode = (text: string) => new TextEncoder().encode(text)
/** A change that waits half way, so another can commit in between. */
const paused = (workspace: Workspace.Service, key: string, change: (fs: FileSystem.FileSystem) => Effect.Effect<void, any>) =>
  Effect.gen(function*() {
    const reached = yield* Deferred.make<void>()
    const go = yield* Deferred.make<void>()
    let bodies = 0
    const fiber = yield* Effect.forkChild(workspace.change(key, key, (volume) =>
      Effect.gen(function*() {
        bodies++
        yield* change(fileSystem(volume))
        yield* Deferred.succeed(reached, undefined)
        yield* Deferred.await(go)
      }) as never))
    yield* Deferred.await(reached)
    return { finish: Effect.andThen(Deferred.succeed(go, undefined), Fiber.join(fiber)), bodies: () => bodies }
  })

check("nobody sees a change before it commits, and a failed one leaves nothing", (_, { change, files }) =>
  Effect.gen(function*() {
    yield* files.writeFileString("/a", "1")
    const slow = yield* paused({ change } as Workspace.Service, "slow", (fs) => fs.writeFileString("/a", "2"))
    assert.equal(yield* files.readFileString("/a"), "1")
    yield* slow.finish
    assert.equal(yield* files.readFileString("/a"), "2")
    const failed = yield* Effect.flip(change("failed", "failed", (volume) =>
      Effect.andThen(volume.write("/b", encode("x"), "w"), volume.remove("/missing", false, false))))
    assert.equal(failed.code, "ENOENT")
    assert.equal(yield* files.exists("/b"), false)
  }))

check("changes to different files both land; changes that read each other's files run again on the newer tree", (_, workspace) =>
  Effect.gen(function*() {
    const { files } = workspace
    yield* files.writeFileString("/count", "1")
    yield* files.writeFileString("/other", "1")
    const apart = yield* paused(workspace, "apart", (fs) => fs.writeFileString("/other", "2"))
    yield* files.writeFileString("/count", "2")
    yield* apart.finish
    assert.equal(apart.bodies(), 1)
    const together = yield* paused(workspace, "together", (fs) =>
      Effect.flatMap(fs.readFileString("/count"), (text) => fs.writeFileString("/count", `${Number(text) + 1}`)))
    yield* files.writeFileString("/count", "10")
    yield* together.finish
    assert.equal(together.bodies(), 2)
    assert.equal(yield* files.readFileString("/count"), "11")
  }))

check("a directory removed while another change fills it is a conflict, not an orphan", (sql, { files }) =>
  Effect.gen(function*() {
    const store = yield* Store.make(sql)
    yield* files.makeDirectory("/dir")
    const base = yield* store.head
    const draft = Draft.make(store.at(base))
    yield* draft.remove("/dir", true, false)
    yield* files.writeFileString("/dir/new", "kept")
    const error = yield* Effect.flip(
      store.commit({ base, changes: draft.changes, observed: draft.observed }, { key: "k", label: "k", result: "null" })
    )
    assert.equal(error._tag, "WorkspaceConflict")
    assert.equal(yield* files.readFileString("/dir/new"), "kept")
  }))

check("a key lands once", (_, { change, files, log }) =>
  Effect.gen(function*() {
    const append = change("same", "append", (volume) => volume.write("/log", encode("line\n"), "a"))
    yield* append
    yield* append
    assert.equal(yield* files.readFileString("/log"), "line\n")
    assert.equal((yield* log(0)).length, 1)
  }))

check("an attempt that lost its run commits nothing", (sql) =>
  Effect.gen(function*() {
    yield* sql`CREATE TABLE flows_runs (run_id, status, owner_host_id, owner_pid, owner_nonce)`
    yield* sql`CREATE TABLE flows_attempts (run_id, step_key_digest, attempt, state)`
    yield* sql`INSERT INTO flows_runs VALUES ('r', 'running', 'h', 1, 'new')`
    yield* sql`INSERT INTO flows_attempts VALUES ('r', 'd', 1, 'running')`
    const store = yield* Store.make(sql)
    const draft = Draft.make(store.at(0))
    yield* draft.write("/a", encode("late"), "w")
    const commit = (nonce: string) =>
      store.commit({ base: 0, changes: draft.changes, observed: draft.observed }, { key: "k", label: "k", result: "null" }, {
        runId: "r",
        stepKeyDigest: "d",
        attempt: 1,
        owner: { hostId: "h", pid: 1, nonce }
      })
    assert.equal((yield* Effect.flip(commit("old")))._tag, "WorkspaceFenced")
    assert.equal(yield* store.head, 0)
    assert.equal((yield* commit("new")).seq, 1)
  }))

check("a rewind restores a tree, can itself be rewound, and says what it changed", (_, { at, files, log, rewind }) =>
  Effect.gen(function*() {
    yield* files.makeDirectory("/src")
    yield* files.writeFileString("/src/a", "first")
    const [, before] = yield* log(0)
    yield* files.rename("/src", "/lib")
    yield* files.writeFileString("/lib/a", "second")
    const after = (yield* log(0)).at(-1)!
    const back = yield* rewind(before!.seq)
    assert.equal(yield* files.readFileString("/src/a"), "first")
    assert.equal(yield* files.exists("/lib"), false)
    assert.deepEqual([...back.changes].sort(), [["create", "/src"], ["create", "/src/a"], ["remove", "/lib"], ["remove", "/lib/a"]])
    yield* rewind(after.seq)
    assert.equal(yield* files.readFileString("/lib/a"), "second")
    assert.equal(new TextDecoder().decode(yield* (yield* at(before!.seq)).read("/src/a")), "first")
  }))

check("a prune frees old bytes, keeps the current tree, and forgotten trees are refused rather than misread", (sql, workspace) =>
  Effect.gen(function*() {
    const { at, files, log, prune, rewind } = workspace
    for (let i = 0; i < 20; i++) yield* files.writeFile("/big", new Uint8Array(100_000).fill(i))
    const stored = Effect.map(sql<{ n: number }>`SELECT coalesce(sum(length(bytes)), 0) AS n FROM workspace_chunks`, ([row]) => row!.n)
    assert.equal(yield* stored, 2_000_000)
    const last = (yield* log(0)).at(-1)!.seq
    yield* prune(last)
    assert.equal(yield* stored, 100_000)
    assert.equal((yield* files.readFile("/big"))[0], 19)
    assert.equal((yield* Effect.flip(at(5))).code, "ESTALE")
    assert.equal((yield* Effect.flip(rewind(5))).code, "ESTALE")
    assert.equal((yield* Effect.flip(at(999))).code, "ESTALE")
    // A change still reading an older tree keeps it.
    const slow = yield* paused(workspace, "slow", (fs) => Effect.asVoid(fs.readFile("/big")))
    yield* files.writeFile("/other", new Uint8Array(10))
    yield* prune((yield* log(0)).at(-1)!.seq)
    yield* at(last)
    yield* slow.finish
  }))

check("watch reports each committed change under its path, once and in order", (_, { files }) =>
  Effect.gen(function*() {
    yield* files.makeDirectory("/src")
    const events = yield* Effect.forkChild(Stream.runCollect(Stream.take(files.watch("/src", { recursive: true }), 3)))
    yield* Effect.sleep(20)
    yield* files.writeFileString("/elsewhere", "x")
    yield* files.writeFileString("/src/a", "1")
    yield* files.writeFileString("/src/a", "2")
    yield* files.remove("/src/a")
    assert.deepEqual(
      Array.from(yield* Fiber.join(events), ({ _tag, path }) => `${_tag} ${path}`),
      ["Create /src/a", "Update /src/a", "Remove /src/a"]
    )
  }))

check("damage is an error, never wrong bytes", (sql, { files }) =>
  Effect.gen(function*() {
    yield* files.writeFileString("/a", "precious")
    yield* sql`UPDATE workspace_chunks SET bytes = ${encode("prec")}`
    assert.match(String(((yield* Effect.exit(files.readFileString("/a"))) as any).cause), /damaged/)
  }))

check("a shell over the workspace answers as bash over a disk", (_, { files }) =>
  Effect.gen(function*() {
    const disk = mkdtempSync(join(process.env.PORT_4414_SCRATCH!, "bash-"))
    yield* files.makeDirectory("/w")
    // just-bash guards its host by blocking `setImmediate`, which Effect schedules on in Node. A browser has none, so
    // the benchmarks keep the guard; these fixed commands run without it.
    const bash = new Bash({ fs: bashFileSystem(files), cwd: "/w", defenseInDepth: false })
    for (
      const line of [
        "mkdir -p src/deep docs && printf 'one\\ntwo\\nthree\\n' > src/a.txt",
        "echo four >> src/a.txt; cat src/a.txt; wc -l < src/a.txt",
        "cp src/a.txt src/b.txt && mv src/b.txt docs/c.txt && ls docs src",
        "cp -r src copy && find . -type f | sort",
        "sed -i 's/two/TWO/' copy/a.txt; diff src/a.txt copy/a.txt; echo $?",
        "grep -rn t src docs copy | sort",
        "ln -s ../src/a.txt docs/link && cat docs/link && readlink docs/link",
        "{ cat docs/c.txt; echo tail; } > docs/c.tmp && mv docs/c.tmp docs/c.txt && tail -n 1 docs/c.txt",
        "cat missing 2>/dev/null; echo $?",
        ["rm -r copy && test -d copy; echo $?", "1\n"],
        "for i in 1 2 3; do echo $i > src/deep/n$i; done; cat src/deep/*",
        "mv src/deep deep && ls deep",
        ["rmdir docs 2>/dev/null; echo $?", "1\n"]
      ]
    ) {
      // Commands that delete run only over the workspace, against a fixed answer: this test removes nothing from disk.
      const [command, expected] = typeof line === "string" ? [line, undefined] : line
      const mine = yield* Effect.promise(() => bash.exec(command))
      if (expected !== undefined) {
        assert.deepEqual([mine.stdout, mine.exitCode], [expected, 0], `${command}: ${mine.stderr}`)
        continue
      }
      const theirs = spawnSync("bash", ["-c", command], { cwd: disk, encoding: "utf8", env: { PATH: process.env.PATH, LC_ALL: "C" } })
      assert.deepEqual([mine.stdout, mine.exitCode], [theirs.stdout, theirs.status], `${command}: ${mine.stderr}`)
    }
    // `copy` is still on disk, where nothing removed it.
    const left = (readdirSync(disk, { recursive: true }) as Array<string>).filter((name) => name.split("/")[0] !== "copy")
    assert.deepEqual([...(yield* files.readDirectory("/w", { recursive: true }))].sort(), left.sort())
    for (const name of left) {
      if (statSync(join(disk, name)).isFile()) {
        assert.equal(yield* files.readFileString(`/w/${name}`), readFileSync(join(disk, name), "utf8"), name)
      }
    }
  }))
