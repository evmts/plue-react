/**
 * The two native programs an application carries inside itself.
 *
 * `build/embedded.ts` is written by `scripts/prepare.ts`. Its imports use
 * `with { type: "file" }`, so running from source reads them from disk and
 * `bun build --compile` puts their bytes in the executable.
 */
import { createHash, randomBytes } from "node:crypto"
import { lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve, sep } from "node:path"
import { helper, keeper } from "../build/embedded.ts"

export interface Staged {
  readonly keeper: string
  /** The published filesystem helper from `@smthrs/platform-node`. */
  readonly helper: string
  /** A private directory for per-command homes and temporary files. */
  readonly scratch: string
}

const uid = process.getuid?.()

const privateDirectory = (directory: string): void => {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || (uid !== undefined && info.uid !== uid) || (info.mode & 0o077) !== 0) {
    throw new Error(`the native helper directory is not private: ${directory}`)
  }
}

/** Writes `bytes` once per content digest and re-reads what is there before trusting it. */
const place = (base: string, name: string, source: string): string => {
  const bytes = readFileSync(source)
  const digest = createHash("sha256").update(bytes).digest("hex")
  const directory = join(base, digest.slice(0, 32))
  privateDirectory(directory)
  const path = join(directory, name)
  const intact = (): boolean => {
    try {
      const info = lstatSync(path)
      return info.isFile() && info.nlink === 1 && (uid === undefined || info.uid === uid) &&
        createHash("sha256").update(readFileSync(path)).digest("hex") === digest
    } catch {
      return false
    }
  }
  if (!intact()) {
    const temporary = join(directory, `.${name}.${process.pid}.${randomBytes(6).toString("hex")}`)
    writeFileSync(temporary, bytes, { flag: "wx", mode: 0o500 })
    // Concurrent starters each publish a complete file; readers never see a partial one.
    renameSync(temporary, path)
    if (!intact()) throw new Error(`the native helper could not be staged: ${path}`)
  }
  return path
}

const staged = new Map<string, Staged>()

/**
 * Stages the embedded programs outside `workspaceRoot`. A base on a filesystem
 * mounted `noexec`, or inside the workspace, is skipped.
 */
export const stage = (workspaceRoot: string | undefined): Staged => {
  const root = workspaceRoot === undefined ? "" : resolve(workspaceRoot)
  const known = staged.get(root)
  if (known !== undefined) return known
  const reasons: Array<string> = []
  const bases = [process.env.FLOW_NATIVE_DIR, tmpdir(), join(homedir(), ".cache")].filter((base) => base !== undefined)
  for (const candidate of bases) {
    const base = join(resolve(candidate), `flow-native-${uid ?? "user"}`)
    if (root !== "" && `${base}${sep}`.startsWith(root === sep ? sep : `${root}${sep}`)) {
      reasons.push(`${base} is inside the workspace`)
      continue
    }
    try {
      privateDirectory(base)
      const scratch = join(base, "runs")
      privateDirectory(scratch)
      const placed = { keeper: place(base, "keeper", keeper), helper: place(base, "smithers-jj-export", helper), scratch }
      const probe = Bun.spawnSync([placed.keeper, "probe"], { env: {}, stdout: "ignore", stderr: "ignore" })
      if (probe.exitCode !== 0) throw new Error(`${base} does not allow execution`)
      staged.set(root, placed)
      return placed
    } catch (cause) {
      reasons.push(cause instanceof Error ? cause.message : String(cause))
    }
  }
  throw new Error(`no private executable location for the native helpers: ${reasons.join("; ")}`)
}
