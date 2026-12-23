/**
 * Real repositories and real processes for the `smithers-ci` tests.
 */

import { execFile, execFileSync, spawn as spawnChild, spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import type { TestContext } from "vitest"
import { gitArguments } from "../../src/replay/Git.vibe"

/** A justfile whose CI is `ci`: it needs `test`, which needs `build`. */
export const justfile = [
  "build:",
  "    zig build",
  "",
  "test: build",
  "    zig build test",
  "    zig build check",
  "",
  "ci: test",
  ""
]
  .join(
    "\n"
  )

/** A justfile whose every recipe passes, for a test that needs a CI that passes on any machine. */
export const passingJustfile = "build:\n    true\n\ntest: build\n    true\n\nci: test\n"

/**
 * Runs git in `root` as a fixed author, apart from the machine's configuration,
 * with no upkeep of its own, as smithers-ci runs it: git 2.47 and later
 * otherwise leave a maintenance running after each commit, which takes
 * `.git/objects/maintenance.lock` while a case compares the repository byte
 * for byte.
 */
export const git = (root: string, ...args: ReadonlyArray<string>): string =>
  execFileSync("git", gitArguments(args), {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Smithers CI test",
      GIT_AUTHOR_EMAIL: "ci@example.invalid",
      GIT_COMMITTER_NAME: "Smithers CI test",
      GIT_COMMITTER_EMAIL: "ci@example.invalid",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null"
    }
  })

/** The commit `HEAD` names in a repository. */
export const head = (root: string): string => git(root, "rev-parse", "HEAD").trim()

/** Use the path git and child processes see, even when TMPDIR points through a symlink. */
export const temporary = (prefix: string): string => mkdtempSync(join(realpathSync(tmpdir()), `smithers-ci-${prefix}-`))

/** Removes a directory made by {@link temporary} or {@link repository}. */
export const remove = (path: string): void => rmSync(path, { recursive: true, force: true })

/** One entry of a directory held in memory, by its path from the top; a directory comes before what it holds. */
type Held =
  | { readonly kind: "directory"; readonly path: string; readonly mode: number }
  | { readonly kind: "file"; readonly path: string; readonly mode: number; readonly bytes: Buffer }
  | { readonly kind: "link"; readonly path: string; readonly target: string }

/** Everything under `root`, `.git` and its empty directories included. */
const hold = (root: string): ReadonlyArray<Held> => {
  const held: Array<Held> = []
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const at = join(directory, entry.name)
      const path = relative(root, at)
      if (entry.isSymbolicLink()) held.push({ kind: "link", path, target: readlinkSync(at) })
      else {
        const mode = statSync(at).mode & 0o777
        if (entry.isDirectory()) {
          held.push({ kind: "directory", path, mode })
          walk(at)
        } else held.push({ kind: "file", path, mode, bytes: readFileSync(at) })
      }
    }
  }
  walk(root)
  return held
}

/** Writes what {@link hold} gave into the empty directory `root`: files of its own, sharing none. */
const writeHeld = (root: string, held: ReadonlyArray<Held>): void => {
  for (const entry of held) {
    const at = join(root, entry.path)
    if (entry.kind === "directory") mkdirSync(at, { mode: entry.mode })
    else if (entry.kind === "link") symlinkSync(entry.target, at)
    else writeFileSync(at, entry.bytes, { mode: entry.mode })
  }
}

/** What git made for each list of subjects this test file asked {@link repository} for, as it was before any case. */
const built = new Map<string, ReadonlyArray<Held>>()

/**
 * A git repository with a justfile and one commit per subject, each changing
 * one more file. A subject holding `[mismatch]` makes the test replay report a
 * mismatch for that commit.
 *
 * Git makes the first repository of each list of subjects. Making one starts
 * two git processes per commit, each of which stops every concurrent case of
 * the worker, and hundreds of cases ask for the same one. So a later call
 * writes the same bytes to a directory of its own and starts git once.
 */
export const repository = (subjects: ReadonlyArray<string> = ["first", "second", "third"]): string => {
  // Keep a bounded set of small histories. Generated and long histories
  // can have a different subject on every call.
  if (subjects.length > 10 || subjects.some((subject) => subject.length > 256)) return build(subjects)
  const key = JSON.stringify(subjects)
  const held = built.get(key)
  if (held === undefined) {
    const root = build(subjects)
    if (built.size === 8) built.clear()
    built.set(key, hold(root))
    return root
  }
  const root = temporary("repo")
  try {
    writeHeld(root, held)
    // The new files have different inodes and timestamps. Refresh before
    // plumbing commands or the first status check observes a stale index.
    git(root, "update-index", "--refresh")
    return root
  } catch (error) {
    remove(root)
    throw error
  }
}

const build = (subjects: ReadonlyArray<string>): string => {
  const root = temporary("repo")
  git(root, "init", "--quiet", "--initial-branch=main")
  writeFileSync(join(root, "justfile"), justfile)
  for (const [index, subject] of subjects.entries()) {
    mkdirSync(join(root, "src"), { recursive: true })
    writeFileSync(join(root, "src", `${index}.zig`), `pub const n = ${index};\n`)
    git(root, "add", "--all")
    git(root, "commit", "--quiet", "--message", subject)
  }
  return root
}

/** Writes `files` under `root`, then commits everything there, links included. */
export const commit = (root: string, subject: string, files: Readonly<Record<string, string>> = {}): void => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git(root, "add", "--all")
  git(root, "commit", "--quiet", "--message", subject)
}

/**
 * A git repository holding an npm workspace of two packages, `a` and `b`,
 * and a workflow whose one command runs both packages' tests.
 */
export const workspace = (runner = "ubuntu-latest"): string => {
  const root = temporary("workspace")
  const files: Readonly<Record<string, string>> = {
    "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["packages/*"] }),
    "package-lock.json": "{}\n",
    "packages/a/package.json": JSON.stringify({ name: "a", scripts: { test: "node -e 0" } }),
    "packages/b/package.json": JSON.stringify({ name: "b", scripts: { test: "node -e 0" }, dependencies: { a: "*" } }),
    ".github/workflows/ci.yml": [
      "on: [push]",
      "jobs:",
      "  test:",
      `    runs-on: ${runner}`,
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: npm run test --workspaces --if-present",
      ""
    ].join("\n")
  }
  git(root, "init", "--quiet", "--initial-branch=main")
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true })
    writeFileSync(join(root, path), content)
  }
  git(root, "add", "--all")
  git(root, "commit", "--quiet", "--message", "first")
  return root
}

/**
 * Every file under `root`, `.git` included, by relative path: its mode and the
 * SHA-256 of its bytes, or where a link points. Equal snapshots mean a
 * byte-identical tree.
 */
export const snapshot = (root: string): Record<string, string> => {
  const files: Record<string, string> = {}
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isSymbolicLink()) files[relative(root, path)] = `link ${readlinkSync(path)}`
      else {
        const digest = createHash("sha256").update(readFileSync(path)).digest("hex")
        files[relative(root, path)] = `${statSync(path).mode.toString(8)} ${digest}`
      }
    }
  }
  walk(root)
  return files
}

/** The paths whose bytes differ between two snapshots, added and removed ones included. */
export const changed = (before: Record<string, string>, after: Record<string, string>): ReadonlyArray<string> =>
  [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]).sort()

/** What one run of a program printed and how it exited. */
export interface Outcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

const packageRoot = fileURLToPath(new URL("../../", import.meta.url))

/** The real replay runs only those jobs whose runner matches the host. */
export const hostRunner = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest"

/**
 * A private HOME for a replay subprocess. On Linux a HOME under /tmp would make a CLI installed under
 * /home/runner look like another user's software. A nested home keeps the outer home masked while letting
 * the jail mount the CLI and its tools. The caller removes it along with its temporary repositories.
 */
export const temporaryHome = (): string => {
  if (process.platform !== "linux") return temporary("home")
  const home = realpathSync(homedir())
  return packageRoot.startsWith(`${home}/`) || process.execPath.startsWith(`${home}/`)
    ? mkdtempSync(join(home, ".smithers-ci-home-"))
    : temporary("home")
}

/**
 * True when this host can record what a step reads: Linux with a `strace`
 * that can trace a process. A step that names no inputs is then reused until
 * a file it read changes; on any other host it runs on every change.
 */
export const observes = process.platform === "linux" &&
  spawnSync("strace", ["-f", "--seccomp-bpf", "-e", "trace=openat", "-o", "/dev/null", "true"]).status === 0

/** The content-addressed caches warmed by toolCaches. Tests isolating HOME
 * can reuse the compiler output without inheriting any credentials. */
export const compilerCaches = {
  VIBELANG_CACHE_DIR: process.env.VIBELANG_CACHE_DIR,
  NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE
}

/**
 * `env` for a child whose coverage nobody collects. Vitest gives its own workers `NODE_DISABLE_COMPILE_CACHE`
 * under V8 coverage, and a child that inherits it compiles the whole program again on every start, beside the
 * `NODE_COMPILE_CACHE` that toolCaches warmed. A child without such a cache, or whose coverage is collected,
 * keeps its environment as it is.
 */
export const reusingCompiledCode = (env: NodeJS.ProcessEnv): NodeJS.ProcessEnv => {
  if (env.NODE_COMPILE_CACHE === undefined || env.NODE_V8_COVERAGE !== undefined) return env
  const { NODE_DISABLE_COMPILE_CACHE: _disabled, ...rest } = env
  return rest
}

/** A child can opt out or collect coverage even when the worker does neither. */
const childEnvironment = (overrides: Readonly<Record<string, string>>): NodeJS.ProcessEnv => ({
  ...(overrides["NODE_V8_COVERAGE"] === undefined ? reusingCompiledCode(process.env) : process.env),
  ...overrides
})

/** The published executable. */
export const bin = join(packageRoot, "bin", "smithers-ci.mjs")

/** The same program over the test parts in `parts.vibe`. */
export const program = join(packageRoot, "test", "cli", "program.mjs")

/** Runs a Node entry as a child process in `cwd` and collects what it printed. */
export const spawn = (
  entry: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: NodeJS.ProcessEnv = process.env
): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [entry, ...args],
      // A real replay runs the repository's commands and the generated targets.
      { cwd, env: reusingCompiledCode(env), encoding: "utf8", timeout: 540_000 },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") reject(error)
        else resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr })
      }
    )
  })

/**
 * A `PATH` with the same programs as this one but `program`: each directory
 * that holds it is replaced by a directory of links to everything else in it.
 */
export const pathWithout = (program: string, parent: string): string =>
  (process.env["PATH"] ?? "").split(":").map((directory, index) => {
    if (!existsSync(join(directory, program))) return directory
    const links = join(parent, `path-${index}`)
    mkdirSync(links, { recursive: true })
    for (const name of readdirSync(directory)) {
      if (name !== program) symlinkSync(join(directory, name), join(links, name))
    }
    return links
  }).join(":")

/** Runs a Node entry as {@link spawn} does, with `env` added to this process's environment. */
export const spawnWith = (
  entry: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>>
): Promise<Outcome> =>
  new Promise((resolve, reject) => {
    execFile(
      process.execPath,
      [entry, ...args],
      { cwd, encoding: "utf8", timeout: 540_000, env: childEnvironment(env) },
      (error, stdout, stderr) => {
        if (error !== null && typeof error.code !== "number") reject(error)
        else resolve({ code: error === null ? 0 : Number(error.code), stdout, stderr })
      }
    )
  })

/**
 * Starts a Node entry as a child process in `cwd`, with `env` added to this
 * process's environment. `done` resolves when it has ended and its output is
 * closed; `signal` sends it a signal.
 */
export const start = (
  entry: string,
  args: ReadonlyArray<string>,
  cwd: string,
  env: Readonly<Record<string, string>> = {}
) => {
  const child = spawnChild(process.execPath, [entry, ...args], {
    cwd,
    env: childEnvironment(env),
    stdio: ["ignore", "pipe", "pipe"]
  })
  const printed = { stdout: "", stderr: "" }
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => void (printed.stdout += chunk))
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => void (printed.stderr += chunk))
  const done = new Promise<Outcome>((resolve) => {
    child.on("close", (code) => resolve({ code: code ?? -1, ...printed }))
  })
  return {
    done,
    printed: (): Outcome => ({ code: -1, ...printed }),
    signal: (signal: "SIGINT" | "SIGTERM") => child.kill(signal)
  }
}

/** Whether a process with this id exists. */
export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/**
 * Skips the running case because this host cannot give it what it needs, and says why: in the reporter's note,
 * and on standard error, which a reporter prints whatever it shows of skipped cases.
 */
export const skipBecause = (context: TestContext, reason: string): never => {
  process.stderr.write(`skipped: ${reason}\n`)
  return context.skip(reason)
}

/** Waits until `holds`, looking ten times a second; rejects after `limitMs`. */
export const until = async (holds: () => boolean, what: string, limitMs = 100_000): Promise<void> => {
  const end = Date.now() + limitMs
  while (!holds()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

/** Waits for a file another process writes whole, and gives its text. */
export const awaited = async (path: string): Promise<string> => {
  await until(() => existsSync(path) && readFileSync(path, "utf8").trim() !== "", path)
  return readFileSync(path, "utf8")
}

/** A console that records what the program logs, for runs inside this process. */
export const recorder = () => {
  const out: Array<string> = []
  const err: Array<string> = []
  const text = (args: ReadonlyArray<unknown>): string => args.map(String).join(" ")
  const service = {
    ...console,
    log: (...args: ReadonlyArray<unknown>) => void out.push(text(args)),
    error: (...args: ReadonlyArray<unknown>) => void err.push(text(args))
  }
  return {
    service,
    stdout: () => out.map((line) => `${line}\n`).join(""),
    stderr: () => err.map((line) => `${line}\n`).join("")
  }
}

/** A file's text. */
export const read = (path: string): string => readFileSync(path, "utf8")
