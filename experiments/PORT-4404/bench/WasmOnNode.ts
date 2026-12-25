/**
 * The strongest version of today's design that needs no new engine: the published `flows_jj.wasm`, unchanged, run by
 * the published `BrowserJj` over `node:fs`. This overlay supplies what that pair lacks on a real checkout. It keeps
 * `.jj` out of the checkout, shows links as files holding their target, and carries links and executable bits in one
 * extra file of the tree, which it applies again after a restore.
 */
import { Jj, JjError } from "@smthrs/jj"
import * as BrowserJj from "@smthrs/jj/browser/BrowserJj"
import type { SyncFsLike, SyncStatsLike } from "@smthrs/jj/browser/WasiFs"
import * as Effect from "effect/Effect"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { isIgnored, parseRules, type Rules } from "../src/GitCheckout.ts"

/** In the tree, so in every diff as well: the wasm API has no other place for a mode. */
const MODES = ".smithers-modes"
const HIDDEN: ReadonlySet<string> = new Set([".git", ".jj", ".flows"])

/** `node:fs` with the overlay on. */
export const overlay = (root: string, state: string): SyncFsLike => {
  const at = (path: string): string => {
    const inside = path.startsWith("/repo") ? path.slice(6) : ".." // Only /repo exists.
    if (inside === ".jj" || inside.startsWith(".jj/")) return join(state, inside)
    return inside === MODES ? join(state, MODES) : join(root, inside)
  }
  const target = (path: string): string | undefined => {
    try {
      return fs.readlinkSync(path)
    } catch {
      return undefined
    }
  }
  const lstat = (path: string): SyncStatsLike => {
    const stats = fs.lstatSync(at(path))
    if (!stats.isSymbolicLink()) return stats
    return Object.assign(Object.create(stats), { isFile: () => true, isSymbolicLink: () => false })
  }
  return {
    openSync: (path, flags, mode) => {
      const link = flags === "r" ? target(at(path)) : undefined
      if (link === undefined) return fs.openSync(at(path), flags, mode)
      const copy = join(state, "links", createHash("sha1").update(link).digest("hex"))
      if (!fs.existsSync(copy)) fs.writeFileSync(copy, link)
      return fs.openSync(copy, "r")
    },
    closeSync: fs.closeSync,
    readSync: (fd, buffer, offset, length, position) => fs.readSync(fd, buffer, offset, length, position),
    writeSync: (fd, buffer, offset, length, position) => fs.writeSync(fd, buffer, offset, length, position),
    fstatSync: (fd) => fs.fstatSync(fd),
    ftruncateSync: fs.ftruncateSync,
    futimesSync: fs.futimesSync,
    statSync: lstat,
    lstatSync: lstat,
    mkdirSync: (path) => fs.mkdirSync(at(path)),
    readdirSync: (path, options) => {
      const entries = fs.readdirSync(at(path), options).filter((entry) => !HIDDEN.has(entry.name) || path !== "/repo")
        .map((entry) => ({
          name: entry.name,
          isDirectory: () => entry.isDirectory(),
          isFile: () => !entry.isDirectory(),
          isSymbolicLink: () => false
        }))
      const file = { name: MODES, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false }
      return path === "/repo" ? [...entries, file] : entries
    },
    renameSync: (from, to) => fs.renameSync(at(from), at(to)),
    unlinkSync: (path) => fs.unlinkSync(at(path)),
    rmdirSync: (path) => fs.rmdirSync(at(path)),
    readlinkSync: (path) => fs.readlinkSync(at(path)),
    symlinkSync: (link, path) => fs.symlinkSync(link, at(path)),
    utimesSync: (path, atime, mtime) => fs.utimesSync(at(path), atime, mtime)
  }
}

/** Lists the links and executable files that no rule ignores. */
const modesOf = (root: string): string => {
  const links: Array<string> = [], executables: Array<string> = []
  const visit = (directory: string, above: ReadonlyArray<Rules>): void => {
    const entries = fs.readdirSync(join(root, directory), { withFileTypes: true })
    const levels = entries.some((entry) => entry.name === ".gitignore")
      ? [...above, parseRules(fs.readFileSync(join(root, directory, ".gitignore"), "utf8"), directory)]
      : above
    for (const entry of entries) {
      const path = directory + entry.name
      if (HIDDEN.has(entry.name) || isIgnored(levels, path, entry.isDirectory())) continue
      if (entry.isDirectory()) visit(`${path}/`, levels)
      else if (entry.isSymbolicLink()) links.push(path)
      else if ((fs.lstatSync(join(root, path)).mode & 0o100) !== 0) executables.push(path)
    }
  }
  visit("", [])
  return `${JSON.stringify({ links: links.sort(), executables: executables.sort() }, null, 1)}\n`
}

const applyModes = (root: string, state: string): void => {
  const modes = JSON.parse(fs.readFileSync(join(state, MODES), "utf8")) as Record<string, Array<string>>
  const replace = (path: string, create: (temporary: string) => void): void => {
    const temporary = join(root, dirname(path), ".smithers-modes-tmp")
    create(temporary)
    fs.renameSync(temporary, join(root, path))
  }
  for (const path of modes.links!) {
    const file = join(root, path)
    if (fs.lstatSync(file).isSymbolicLink()) continue
    replace(path, (temporary) => fs.symlinkSync(fs.readFileSync(file, "utf8"), temporary))
  }
  for (const path of modes.executables!) {
    const file = join(root, path)
    if ((fs.statSync(file).mode & 0o100) !== 0) continue
    replace(path, (temporary) => fs.writeFileSync(temporary, fs.readFileSync(file), { mode: 0o755 }))
  }
}

/** The published engine. */
export const engine = (): Uint8Array =>
  new Uint8Array(fs.readFileSync(createRequire(import.meta.url).resolve("@smthrs/jj/wasm/flows_jj.wasm")))

export const make = (root: string, state = join(root, ".flows/wasm"), wasm = engine()): Jj => {
  fs.mkdirSync(join(state, "links"), { recursive: true })
  const jj = BrowserJj.make({ fs: overlay(root, state), wasm, root: "/repo" })
  const step = (work: () => void) =>
    Effect.try({
      try: work,
      catch: (cause) =>
        new JjError({ code: "unknown", module: "WasmOnNode", method: "modes", command: "", message: String(cause) })
    })
  const writeModes = step(() => {
    const text = modesOf(root), path = join(state, MODES)
    if (!fs.existsSync(path) || fs.readFileSync(path, "utf8") !== text) fs.writeFileSync(path, text)
  })
  const service = Jj.of({
    ...jj,
    snapshot: () => Effect.andThen(writeModes, jj.snapshot()),
    restore: (revision) =>
      writeModes.pipe(Effect.andThen(jj.restore(revision)), Effect.andThen(step(() => applyModes(root, state)))),
    diff: (from, to) => Effect.andThen(writeModes, jj.diff(from, to)),
    status: () => Effect.andThen(writeModes, jj.status())
  })
  return service
}
