/**
 * Additional file and socket grants for macOS replay.
 *
 * @since 1.0.0
 */

import { macBaseProfile } from "@smthrs/platform-node/NodeGitWorkspace"
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import { isPlannerLease, macRoot } from "../replay/ReplayRoot.ts"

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
    macBaseProfile,
    "(allow file-read* file-map-executable (literal (param \"RUNTIME\")))",
    "(allow file-read* file-map-executable (subpath \"/Library/Developer/CommandLineTools\") (subpath \"/private/var/db/xcode_select_link\"))",
    "(allow file-read-metadata (literal \"/\") (literal \"/private\") (literal \"/private/var\") (literal \"/tmp\") (literal \"/private/tmp\") (literal \"/private/var/tmp\") (literal \"/var/tmp\") (literal \"/var\"))"
  ]
  if (planner) {
    const leases = writes.find((dir) => isPlannerLease(dir, macRoot))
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
