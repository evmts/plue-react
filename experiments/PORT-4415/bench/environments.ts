/**
 * The machines a single-file application may land on, recreated on one Linux
 * host without changing it. Everything is a fresh directory; nothing is
 * deleted afterwards.
 */
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync } from "node:fs"
import { dirname, join, resolve } from "node:path"

export interface Outcome {
  readonly code: number | null
  readonly signal: string | number | null
  readonly out: string
  readonly err: string
}

export const run = async (
  argv: ReadonlyArray<string>,
  options: { readonly cwd?: string; readonly env?: Record<string, string>; readonly timeoutMs?: number } = {}
): Promise<Outcome> => {
  const child = Bun.spawn([...argv], {
    cwd: options.cwd ?? "/",
    env: options.env ?? {},
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: options.timeoutMs ?? 60_000,
    killSignal: "SIGKILL"
  })
  const [out, err] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
  await child.exited
  return { code: child.exitCode, signal: child.signalCode, out, err }
}

/** The shared objects a program loads, as the dynamic linker reports them. */
const libraries = (program: string): ReadonlyArray<string> => {
  const listed = Bun.spawnSync(["ldd", program], { stderr: "ignore" }).stdout.toString()
  return [...listed.matchAll(/(?:=> )?(\/\S+) \(0x/g)].map((match) => match[1]!)
}

/** A root filesystem that holds the application, the C library it loads, and nothing else. */
export const emptyRoot = (base: string, app: string, extra: ReadonlyArray<string> = []): string => {
  const root = join(mkdtempSync(join(base, "root-")), "fs")
  const before = process.umask(0) // so that an unprivileged user can write where a container lets it
  mkdirSync(root, { mode: 0o755 })
  for (const directory of ["proc", "dev"]) mkdirSync(join(root, directory), { mode: 0o755 })
  for (const directory of ["tmp", "work"]) mkdirSync(join(root, directory), { mode: 0o777 })
  process.umask(before)
  linkSync(app, join(root, "app"))
  for (const program of extra) {
    const at = join(root, "usr/bin", program.split("/").at(-1)!)
    mkdirSync(dirname(at), { recursive: true })
    copyFileSync(program, at)
  }
  for (const library of new Set([app, ...extra].flatMap(libraries))) {
    const at = join(root, library)
    if (existsSync(at)) continue
    mkdirSync(dirname(at), { recursive: true })
    copyFileSync(library, at)
  }
  return root
}

/**
 * Runs the application as the first process of a private pid and mount
 * namespace over `root`, which is how a container starts its entry point.
 * Needs root on the test machine; the mounts end with the namespace.
 */
export const inEmptyRoot = (root: string, args: ReadonlyArray<string>, user = "0:0"): ReadonlyArray<string> => [
  "/usr/bin/unshare",
  "--mount",
  "--pid",
  "--fork",
  "--kill-child",
  "/bin/sh",
  "-c",
  `mount -t proc proc "$1/proc" && mount --rbind /dev "$1/dev" && root=$1 user=$2 && shift 2 && ` +
  `exec /usr/sbin/chroot --userspec="$user" "$root" /app "$@"`,
  "empty-root",
  resolve(root),
  user,
  ...args
]

/** Drops every capability and refuses new user namespaces. */
export const withoutNamespaces = (helper: string, argv: ReadonlyArray<string>): ReadonlyArray<string> => [
  "/usr/bin/setpriv",
  "--bounding-set=-all",
  "--inh-caps=-all",
  helper,
  ...argv
]
