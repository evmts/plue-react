/**
 * Differential tests: every question goes to the published helper and to an
 * alternative, over two workspaces built the same way, and the answers must
 * agree. The helper is the reference; nothing here restates its rules.
 * `PORT4417_BROKER=<binary>` checks approach B the same way.
 */
import * as KernelFileSystem from "@smthrs/kernel/FileSystem"
import { Result } from "effect"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import * as nodefs from "node:fs"
import { dirname, join } from "node:path"
import { after, before, describe, it } from "node:test"
import * as PersistentHelper from "../src/PersistentHelper.ts"
import * as PathBased from "./PathBased.ts"
import { candidate, directory, type FileSystem, type Host, original, type Session, session } from "./support.ts"

/** A workspace with everything the confinement rules treat specially. */
const build = (): string => {
  const parent = directory("parity")
  const root = join(parent, "workspace")
  nodefs.mkdirSync(join(root, "src/deep/er"), { recursive: true })
  nodefs.mkdirSync(join(root, "empty"))
  nodefs.mkdirSync(join(parent, "outside"))
  nodefs.writeFileSync(join(parent, "outside/secret.txt"), "outside\n")
  nodefs.writeFileSync(join(root, "plain.txt"), "plain\n", { mode: 0o640 })
  nodefs.writeFileSync(join(root, "nothing.txt"), "")
  nodefs.writeFileSync(join(root, "src/é 雪.txt"), "unicode ✓\n")
  nodefs.writeFileSync(join(root, "src/bytes.bin"), Buffer.from([0, 255, 254, 13, 10]))
  nodefs.writeFileSync(join(root, "src/deep/er/leaf"), "leaf")
  for (const name of ["Z", "a", "\u{10000}", "\uE000", "10", "9"]) nodefs.writeFileSync(join(root, "src/deep", name), name)
  nodefs.writeFileSync(join(root, "twice"), "two names")
  nodefs.linkSync(join(root, "twice"), join(root, "twice-again"))
  nodefs.symlinkSync(join(parent, "outside/secret.txt"), join(root, "to-secret"))
  nodefs.symlinkSync(join(parent, "outside"), join(root, "to-outside"))
  nodefs.symlinkSync("plain.txt", join(root, "to-plain"))
  nodefs.symlinkSync("src", join(root, "to-src"))
  nodefs.symlinkSync("gone", join(root, "to-nothing"))
  nodefs.symlinkSync("loop", join(root, "loop"))
  execFileSync("mkfifo", [join(root, "pipe")])
  return root
}

const paths = [
  ".",
  "plain.txt",
  "nothing.txt",
  "src",
  "src/",
  "src//deep/./er/leaf",
  "src/é 雪.txt",
  "src/bytes.bin",
  "src/deep",
  "plain.txt/child",
  "absent",
  "absent/child",
  "twice",
  "to-secret",
  "to-outside/secret.txt",
  "to-plain",
  "to-src/deep/er/leaf",
  "to-nothing",
  "loop",
  "pipe",
  "../outside/secret.txt",
  "src/../../outside/secret.txt",
  "/etc/hostname"
]

/** Times and identities differ between two copies of a tree; everything else must not. */
const comparable = (value: unknown, root: string): unknown => {
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex")
  if (typeof value === "string") return value.replaceAll(dirname(root), "<parent>")
  if (Array.isArray(value)) return value.map((item) => comparable(item, root))
  if (value !== null && typeof value === "object" && "nlink" in value) {
    const { blksize, blocks, gid, mode, nlink, rdev, size, type, uid } = value as FileSystem.File.Info
    return JSON.stringify({ blksize, blocks, gid, mode, nlink, rdev, size, type, uid }, (_, field) =>
      typeof field === "bigint" ? String(field) : field)
  }
  return value
}

/** Every entry below `root`, by hand: Bun's recursive `readdir` stops at a looping link. */
const snapshot = (root: string, below = ""): ReadonlyArray<string> =>
  nodefs.readdirSync(join(root, below)).sort().flatMap((name) => {
    const path = join(below, name)
    const info = nodefs.lstatSync(join(root, path))
    const content = info.isFile()
      ? nodefs.readFileSync(join(root, path), "hex")
      : info.isSymbolicLink()
      ? nodefs.readlinkSync(join(root, path)).split("/").pop()
      : ""
    const line = `${path} ${info.mode.toString(8)} ${info.nlink} ${content}`
    return info.isDirectory() ? [line, ...snapshot(root, path)] : [line]
  })

const reads: Record<string, (fs: FileSystem.FileSystem, path: string) => Parameters<Session["outcome"]>[0]> = {
  stat: (fs, path) => fs.stat(path),
  exists: (fs, path) => fs.exists(path),
  readFile: (fs, path) => fs.readFile(path),
  readFileString: (fs, path) => fs.readFileString(path),
  readLink: (fs, path) => fs.readLink(path),
  realPath: (fs, path) => fs.realPath(path),
  readDirectory: (fs, path) => fs.readDirectory(path),
  recursive: (fs, path) => fs.readDirectory(path, { recursive: true })
}

interface Side {
  readonly root: string
  readonly session: Session
}
const side = async (host: (root: string) => Host): Promise<Side> => {
  const root = build()
  return { root, session: await session(root, host(root)) }
}

const subjects: Record<string, (root: string) => Host> = {
  "in-process": candidate,
  ...(process.env.PORT4417_BROKER === undefined
    ? {}
    : { "persistent helper": () => PersistentHelper.layer(process.env.PORT4417_BROKER!) })
}

for (const [name, subject] of Object.entries(subjects)) describe(`${name} answers agree with the published helper`, () => {
  const sides: Array<Side> = []
  before(async () => {
    sides.push(await side(() => original), await side(subject))
  })
  after(() => Promise.all(sides.map((side) => side.session.close())))

  const same = async (label: string, ask: (fs: FileSystem.FileSystem) => Parameters<Session["outcome"]>[0]) => {
    const [reference, answer] = await Promise.all(
      sides.map(async ({ root, session }) => comparable(await session.outcome(ask(session.fs)), root))
    )
    assert.deepEqual(answer, reference, label)
    return reference
  }

  it("reads", async () => {
    const seen = new Set<unknown>()
    for (const path of paths) {
      const answers = await Promise.all(
        Object.entries(reads).map(([name, read]) => same(`${name} ${path}`, (fs) => read(fs, path)))
      )
      for (const answer of answers) if (typeof answer === "string" && answer.startsWith("!")) seen.add(answer)
    }
    // The fixture must reach refusals, or agreement would be agreement on nothing.
    assert.ok(seen.has("!PermissionDenied") && seen.has("!NotFound") && seen.has("!BadResource"), [...seen].join())
  })

  it("answers batches", async () => {
    const requests = paths.flatMap((path): Array<KernelFileSystem.BatchRequest> => [
      { operation: "digest", path },
      { operation: "digest", path, content: true },
      { operation: "stat", path },
      { operation: "readDirectory", path },
      { operation: "readDirectory", path, options: { recursive: true } }
    ])
    const [reference, answer] = await Promise.all(sides.map(async ({ root, session }) => {
      const answered: Array<unknown> = []
      for (let offset = 0; offset < requests.length; offset += 50) {
        const response = await session.outcome(
          KernelFileSystem.batch(session.fs)!.execute(requests.slice(offset, offset + 50))
        )
        // One refused path can refuse the whole batch, so those are asked again alone.
        const parts = typeof response === "string"
          ? await Promise.all(requests.slice(offset, offset + 50).map((request) =>
            session.outcome(KernelFileSystem.batch(session.fs)!.execute([request]))
          ))
          : [response]
        for (const part of parts) {
          if (typeof part === "string") answered.push(part)
          else {
            for (const { index, path, result } of part.entries) {
              const value = Result.isSuccess(result) ? result.success : `!${result.failure.reason._tag}`
              const fields = typeof value === "string" ? value : Object.values(value).map((field) => comparable(field, root))
              answered.push([index, comparable(path, root), fields])
            }
          }
        }
      }
      return answered
    }))
    assert.deepEqual(answer, reference)
    assert.ok(JSON.stringify(reference).includes("!BadResource"))
  })

  it("lists a directory too long to read inline", async () => {
    // Surrogate pairs sort differently as UTF-16 and as the bytes on disk.
    const names = ["\u{10000}", "\uFFFD", "\uE000", ...Array.from({ length: 3000 }, (_, index) => `${"long".repeat(8)}-${index}`)]
    for (const { root } of sides) {
      nodefs.mkdirSync(join(root, "long/below"), { recursive: true })
      for (const name of names) nodefs.writeFileSync(join(root, "long", name), "")
      nodefs.writeFileSync(join(root, "long/below/leaf"), "")
      assert.ok(nodefs.statSync(join(root, "long")).size > 64 * 1024, "the fixture must take the pooled path")
    }
    const flat = await same("flat", (fs) => fs.readDirectory("long"))
    const deep = await same("recursive", (fs) => fs.readDirectory("long", { recursive: true }))
    assert.equal((flat as Array<string>).length, names.length + 1)
    assert.equal((deep as Array<string>).length, names.length + 2)
  })

  it("writes, creates and renames", async () => {
    for (const path of paths) {
      for (const flag of ["r+", "w", "wx", "a", "w+", "ax+"] as const) {
        await same(`write ${flag} ${path}`, (fs) => fs.writeFileString(path, `${flag};`, { flag, mode: 0o640 }))
      }
      await same(`mkdir ${path}`, (fs) => fs.makeDirectory(path))
      await same(`mkdir -p ${path}`, (fs) => fs.makeDirectory(`${path}/made/by/test`, { recursive: true }))
    }
    for (const from of ["src/bytes.bin", "to-plain", "twice", "absent", "src/deep", "."]) {
      for (const to of ["moved", "to-src", "absent-directory/x", "empty", "../outside/x"]) {
        await same(`rename ${from} ${to}`, (fs) => fs.rename(from, to))
      }
    }
    assert.deepEqual(snapshot(sides[1]!.root), snapshot(sides[0]!.root))
    for (const { root } of sides) {
      assert.equal(nodefs.readFileSync(join(root, "../outside/secret.txt"), "utf8"), "outside\n")
      assert.deepEqual(nodefs.readdirSync(join(root, "../outside")), ["secret.txt"])
    }
  })

  it("random sequences leave the same tree", async () => {
    // xorshift32: the sequence is fixed, so a failure can be replayed.
    let state = 0x4417
    const next = (below: number) => {
      state ^= state << 13
      state ^= state >>> 17
      state ^= state << 5
      return (state >>> 0) % below
    }
    const names = ["a", "b", "c", "a/x", "a/y", "b/x", "b/x/z", "to-plain", "to-src", "twice", "empty/q"]
    const pick = () => names[next(names.length)]!
    for (let step = 0; step < 300; step++) {
      const [from, to, kind, size, recursive] = [pick(), pick(), next(7), next(5000), next(2) === 0]
      await same(`step ${step}`, (fs) =>
        kind === 0
          ? fs.writeFile(from, new Uint8Array(size).fill(step))
          : kind === 1
          ? fs.makeDirectory(from, { recursive })
          : kind === 2
          ? fs.rename(from, to)
          : kind === 3
          ? fs.writeFileString(from, "+", { flag: "a" })
          : kind === 4
          ? fs.readFile(from)
          : kind === 5
          ? fs.readDirectory(from, { recursive: true })
          : fs.stat(from))
    }
    assert.deepEqual(snapshot(sides[1]!.root), snapshot(sides[0]!.root))
  })
})

it("the comparison notices a host that follows links (negative control)", { timeout: 60_000 }, async () => {
  const [reference, naive] = [await side(() => original), await side(() => PathBased.over(original))]
  const different: Array<string> = []
  // Opening the FIFO would block a path-based host for good.
  for (const path of paths.filter((path) => path !== "pipe")) {
    for (const [name, read] of Object.entries(reads)) {
      const [expected, answer] = await Promise.all(
        [reference, naive].map(async ({ root, session }) => comparable(await session.outcome(read(session.fs, path)), root))
      )
      if (JSON.stringify(answer) !== JSON.stringify(expected)) different.push(`${name} ${path}`)
    }
  }
  assert.ok(different.includes("readFileString twice"), `only noticed: ${different.join()}`)
  await Promise.all([reference.session.close(), naive.session.close()])
})
