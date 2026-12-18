/**
 * The local, network-free process boundary for an editable trusted Git view.
 *
 * @since 1.0.0
 */

import { spawnSync, type SpawnSyncOptions } from "node:child_process"
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { WorkspaceHostError } from "./WorkspaceHostError.ts"

/**
 * Deny-default profile shared by named Git views and macOS replay. Paths enter as parameters.
 *
 * @category constants
 * @since 1.0.0
 */
export const macBaseProfile = `(version 1)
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

const profile = `${macBaseProfile}
(allow file-read* file-write* file-map-executable
  (subpath (param "ROOT")) (subpath (param "SCRATCH")))
(deny file-write* (literal (param "GIT")))`

interface Runtime {
  readonly platform: NodeJS.Platform
  readonly exists: (path: string) => boolean
  readonly launch: (engine: string, args: ReadonlyArray<string>, options: SpawnSyncOptions) => {
    readonly status: number | null
    readonly error?: Error | undefined
  }
}

const linux = (root: string, exists: Runtime["exists"]): Array<string> => {
  const flags = ["--unshare-all", "--die-with-parent", "--new-session", "--cap-drop", "ALL"]
  for (const path of ["/usr", "/bin", "/lib", "/lib64"]) {
    if (exists(path)) flags.push("--ro-bind", path, path)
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
export const isolated = (
  root: string,
  command: ReadonlyArray<string>,
  workers: number,
  { platform, exists, launch }: Runtime = { platform: process.platform, exists: existsSync, launch: spawnSync }
): number => {
  const darwin = platform === "darwin"
  const engine = darwin ? "/usr/bin/sandbox-exec" : "/usr/bin/bwrap"
  if ((!darwin && platform !== "linux") || !exists(engine)) {
    throw new WorkspaceHostError(
      "GitIsolation",
      "No local isolation runtime. Use macOS sandbox-exec or install bubblewrap on Linux."
    )
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "smithers-sandbox-")))
  try {
    const flags = darwin
      ? ["-D", "ROOT=" + root, "-D", "SCRATCH=" + scratch, "-D", "GIT=" + join(root, ".git"), "-p", profile]
      : linux(root, exists)
    const home = darwin ? scratch : "/tmp"
    const result = launch(engine, [...flags, ...command], {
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
