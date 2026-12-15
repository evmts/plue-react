/**
 * The local, network-free process boundary for an editable Smithers CI view.
 *
 * @since 1.0.0
 */

import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"

// Keep the platform default deny, including networking and access to sibling
// worktrees. ROOT and SCRATCH are profile parameters, never interpolated code.
const platform = `(version 1)
(deny default)
(import "system.sb")
(allow process-exec process-fork sysctl-read)
(allow file-read* file-map-executable
  (subpath "/bin") (subpath "/usr/bin") (subpath "/usr/local/bin")
  (subpath "/opt/homebrew/bin") (subpath "/opt/homebrew/lib")
  (subpath "/opt/homebrew/Cellar") (subpath "/opt/homebrew/opt")
  (subpath "/usr/local/Cellar") (subpath "/usr/local/lib")
  (literal "/opt/homebrew/etc/openssl@4/openssl.cnf") (literal "/opt/homebrew/etc/openssl@3/openssl.cnf")
  (literal "/usr/local/etc/openssl@3/openssl.cnf") (literal "/usr/local/etc/openssl@4/openssl.cnf")
  (literal "/private/var/select/sh"))
(allow file-read* file-write* (literal "/dev/null"))
(allow file-read* (literal "/dev/random") (literal "/dev/urandom"))
(deny network*)`

const profile = `${platform}
(allow file-read* file-write* file-map-executable
  (subpath (param "ROOT")) (subpath (param "SCRATCH")))
(deny file-write* (literal (param "GIT")))`

const linux = (root: string): Array<string> => {
  const flags = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"]
  for (const path of ["/usr", "/bin", "/lib", "/lib64"]) {
    if (existsSync(path)) flags.push("--ro-bind", path, path)
  }
  return [
    ...flags,
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
    "--bind",
    root,
    "/workspace",
    "--ro-bind",
    join(root, ".git"),
    "/workspace/.git",
    "--chdir",
    "/workspace",
    "--"
  ]
}

/**
 * Execute only inside the selected local isolation facility. No fallback to
 * direct execution, even when a runtime is installed but unusable.
 *
 * @category commands
 * @since 1.0.0
 */
export const isolated = (root: string, command: ReadonlyArray<string>, workers: number): number => {
  const darwin = process.platform === "darwin"
  const engine = darwin ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
  if ((!darwin && process.platform !== "linux") || !existsSync(engine)) {
    throw new Error("No local isolation runtime. Use macOS sandbox-exec or install bubblewrap on Linux.")
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "smithers-sandbox-")))
  try {
    const flags = darwin
      ? ["-D", "ROOT=" + root, "-D", "SCRATCH=" + scratch, "-D", "GIT=" + join(root, ".git"), "-p", profile]
      : linux(root)
    const home = darwin ? scratch : "/tmp"
    const result = spawnSync(engine, [...flags, ...command], {
      cwd: root,
      env: {
        HOME: home,
        TMPDIR: home,
        PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
        OPENSSL_CONF: "/dev/null",
        SMITHERS_CI_WORKERS: String(workers),
        CI: "true"
      },
      stdio: ["ignore", "inherit", "inherit"]
    })
    if (result.error) throw result.error
    return result.status ?? 1
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Resolve the Apple Git launcher before wrapping it in a clean environment.
 * @category process
 * @throws {never}
 * @since 1.0.0
 */
export const macProgram = (program: string): string => {
  const git = "/Library/Developer/CommandLineTools/usr/bin/git"
  return (program === "git" || program === "/usr/bin/git") && existsSync(git) ? git : program
}

/**
 * Return a deny-default macOS command. Each file capability is a parameter,
 * never executable profile text. Linux-only namespace policies still require
 * a Linux host.
 *
 * @category commands
 * @since 1.0.0
 */
export const macReplay = (
  reads: ReadonlyArray<string>,
  writes: ReadonlyArray<string>,
  tmp: string,
  argv: readonly [string, ...Array<string>],
  planner = false
): readonly [string, ...Array<string>] => {
  const flags: Array<string> = ["-D", "RUNTIME=" + process.execPath]
  const grants = [
    platform,
    "(allow file-read* file-map-executable (literal (param \"RUNTIME\")))",
    "(allow file-read* file-map-executable (subpath \"/Library/Developer/CommandLineTools\") (subpath \"/private/var/db/xcode_select_link\"))",
    "(allow file-read-metadata (literal \"/\") (literal \"/private\") (literal \"/private/var\") (literal \"/tmp\") (literal \"/private/tmp\") (literal \"/private/var/tmp\") (literal \"/var/tmp\") (literal \"/var\"))"
  ]
  if (planner) {
    const leases = writes.find((dir) =>
      /^\/private\/tmp\/smithers-ci-replay-[a-zA-Z0-9]{6}\/planner-machines$/.test(dir)
    )
    if (leases) {
      flags.push("-D", "LEASES=" + leases)
      grants.push(
        "(allow network-bind network-inbound (local unix-socket (subpath (param \"LEASES\"))))",
        "(allow network-outbound (remote unix-socket (subpath (param \"LEASES\"))))"
      )
    }
    flags.push("-D", "SOCKET=" + tmp)
    grants.push(
      "(allow network-bind network-inbound (local unix-socket (subpath (param \"SOCKET\"))))",
      "(allow network-outbound (remote unix-socket (subpath (param \"SOCKET\"))))"
    )
  }
  const parents = new Set<string>()
  for (const path of [process.execPath, ...reads, ...writes]) {
    for (let parent = dirname(path); parent !== dirname(parent); parent = dirname(parent)) parents.add(parent)
  }
  for (const parent of parents) {
    const key = "DIR" + flags.length
    grants.push(`(allow file-read-metadata (literal (param "${key}")))`)
    flags.push("-D", key + "=" + parent)
  }
  for (
    const [paths, rights] of [[reads, "file-read* file-map-executable"], [
      writes,
      "file-read* file-write* file-map-executable"
    ]] as const
  ) {
    for (const path of paths) {
      const key = "ROOT" + flags.length
      grants.push(`(allow ${rights} (subpath (param "${key}")))`)
      flags.push("-D", key + "=" + path)
    }
  }
  return [
    "/usr/bin/sandbox-exec",
    ...flags,
    "-p",
    grants.join("\n"),
    "/usr/bin/env",
    "TMPDIR=" + tmp,
    "OPENSSL_CONF=/dev/null",
    macProgram(argv[0]),
    ...argv.slice(1)
  ]
}
