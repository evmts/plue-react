/**
 * Topological overlay composition and virtual filesystem view over verified
 * producer output manifests ({@link ObservedManifest}).
 *
 * Preflight composes the verified manifests of every upstream producer in exact
 * topological order, applying deletions (`gone`) and per-path output entries
 * (`entries`) on top of the current host view. Whenever proof is incomplete,
 * inconsistent, or crosses an omitted path or symlink ancestor, lookups mark
 * themselves {@link unverified} so callers fall back conservatively.
 *
 * @since 1.0.0
 */

import * as NodeFs from "node:fs"
import * as ObservedManifest from "./ObservedManifest.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * Sentinel returned by {@link VirtualView.measure} when the virtual state of a
 * path cannot be proven safely and the caller must fall back conservatively.
 *
 * @category constants
 * @since 1.0.0
 */
export const unverified = Symbol("smthrs-observed-overlay/unverified")

/**
 * One producer's verified manifest layer in topological execution order.
 *
 * @category models
 * @since 1.0.0
 */
export interface Layer {
  readonly label: string
  readonly ids: ReadonlySet<string>
  readonly manifest: ObservedManifest.Manifest
}

/**
 * Structural filesystem view matching `ObservedReads.Io`.
 *
 * @category models
 * @since 1.0.0
 */
export interface FileSystemView {
  readonly mounts?: (() => ReadonlyArray<readonly [at: string, from: string]>) | undefined
  readonly lstat: (path: string) => NodeFs.Stats
  readonly readlink: (path: string) => string
  readonly readdir: (path: string) => ReadonlyArray<string>
  readonly readFile: (path: string) => Buffer
  readonly head: (path: string, length: number) => Buffer
  readonly digest?: ((path: string) => string) | undefined
}

/**
 * Composed topological overlay of verified upstream producer manifests.
 *
 * @category models
 * @since 1.0.0
 */
export interface Overlay {
  readonly coveredLabels: ReadonlySet<string>
  readonly entries: ReadonlyMap<string, string>
  /** Metadata belongs to the last producer that supplied an entry, just like its bytes. */
  readonly stats?: ObservedManifest.Manifest["stats"]
  readonly owners: ReadonlyMap<string, readonly [label: string, ids: ReadonlySet<string>]>
  readonly childrenByDir: ReadonlyMap<string, ReadonlySet<string>>
  readonly subpathsByDir: ReadonlyMap<string, ReadonlySet<string>>
  readonly deletedRoots: ReadonlySet<string>
  readonly deletedByDir: ReadonlyMap<string, ReadonlySet<string>>
  readonly omitted: ReadonlyArray<string>
  readonly previousByRecord: ReadonlyMap<string, ObservedManifest.Manifest>
}

/**
 * Virtual filesystem view composing an {@link Overlay} over a base host view.
 *
 * @category models
 * @since 1.0.0
 */
export interface VirtualView {
  readonly measure: (absPath: string) => string | typeof unverified
  readonly io: FileSystemView
  readonly hasEntry: (recPath: string) => boolean
  readonly hasDescendant: (recPath: string) => boolean
  readonly isDeleted: (recPath: string) => boolean
  readonly isOmitted: (recPath: string) => boolean
  readonly unverified: () => boolean
  readonly previousState: (label: string, id: string, recPath: string) => string | undefined
  readonly onlyUnchangedOwners: (recPath: string, expectedByLabel: ReadonlyMap<string, string>) => boolean
}

const childRecPath = (dir: string, name: string): string =>
  dir === "." ? name : dir === "/" ? `/${name}` : `${dir}/${name}`

const toRecPath = (absPath: string, root: string): string =>
  absPath === root ? "." : absPath.startsWith(`${root}/`) ? absPath.slice(root.length + 1) : absPath

const toAbsPath = (recPath: string, root: string): string =>
  recPath === "." ? root : recPath.startsWith("/") ? recPath : `${root}/${recPath}`

const addIndex = (map: Map<string, Set<string>>, key: string, value: string): void => {
  let set = map.get(key)
  if (set === undefined) map.set(key, set = new Set())
  set.add(value)
}

/**
 * Composes verified producer manifest layers in exact topological order into one
 * {@link Overlay}. Returns `undefined` on any directory/non-directory conflict
 * across overlapping layers or an entry placed under a deleted or non-directory
 * overlay ancestor.
 *
 * @category overlay
 * @since 1.0.0
 */
export const composeOverlay = (
  layers: ReadonlyArray<Layer>,
  previousByRecord: ReadonlyMap<string, ObservedManifest.Manifest> = new Map()
): Overlay | undefined => {
  const coveredLabels = new Set<string>()
  const entries = new Map<string, string>()
  const stats = new Map<string, readonly [number, number]>()
  const owners = new Map<string, readonly [string, ReadonlySet<string>]>()
  const childrenByDir = new Map<string, Set<string>>()
  const subpathsByDir = new Map<string, Set<string>>()
  const deletedRoots = new Set<string>()
  const deletedByDir = new Map<string, Set<string>>()
  const omittedSet = new Set<string>()
  const isBaseDeleted = (path: string): boolean => {
    if (deletedRoots.has(path)) return true
    for (const anc of ObservedManifest.ancestorsOf(path)) if (deletedRoots.has(anc)) return true
    return false
  }
  const removeSubtree = (target: string): void => {
    const stack = [target]
    for (let index = 0; index < stack.length; index += 1) {
      const current = stack[index]!
      entries.delete(current)
      stats.delete(current)
      owners.delete(current)
      const parent = ObservedManifest.parentOf(current)
      if (parent !== undefined) {
        const siblings = childrenByDir.get(parent)
        siblings?.delete(ObservedManifest.baseOf(current))
        if (siblings !== undefined && siblings.size === 0) childrenByDir.delete(parent)
      }
      childrenByDir.delete(current)
      const below = subpathsByDir.get(current)
      if (below !== undefined) {
        subpathsByDir.delete(current)
        for (const child of below) stack.push(child)
      }
    }
    for (
      let current = target, parent = ObservedManifest.parentOf(current);
      parent !== undefined;
      current = parent, parent = ObservedManifest.parentOf(parent)
    ) {
      const sub = subpathsByDir.get(parent)
      if (sub === undefined) break
      sub.delete(current)
      if (sub.size > 0) break
      subpathsByDir.delete(parent)
      if (entries.has(parent)) break
    }
  }
  const indexSubpaths = (path: string): void => {
    for (
      let current = path, parent = ObservedManifest.parentOf(current);
      parent !== undefined;
      current = parent, parent = ObservedManifest.parentOf(parent)
    ) {
      addIndex(subpathsByDir, parent, current)
    }
  }
  for (const layer of layers) {
    coveredLabels.add(layer.label)
    for (const path of layer.manifest.omitted) omittedSet.add(path)
    for (const gone of layer.manifest.gone) {
      deletedRoots.add(gone)
      const parent = ObservedManifest.parentOf(gone)
      if (parent !== undefined) addIndex(deletedByDir, parent, ObservedManifest.baseOf(gone))
      removeSubtree(gone)
    }
    // `entries` is already sorted in ascending code-unit order (parents before children).
    for (const [path, state] of layer.manifest.entries) {
      for (const anc of ObservedManifest.ancestorsOf(path)) {
        const ancState = entries.get(anc)
        if (ancState !== undefined) {
          if (ancState !== "d") return undefined
        } else if (isBaseDeleted(anc)) return undefined
      }
      const existing = entries.get(path)
      if (existing !== undefined && (existing === "d") !== (state === "d")) return undefined
      entries.set(path, state)
      const stat = layer.manifest.stats?.get(path)
      if (stat === undefined) stats.delete(path)
      else stats.set(path, stat)
      owners.set(path, [layer.label, layer.ids])
      const parent = ObservedManifest.parentOf(path)
      if (parent !== undefined) addIndex(childrenByDir, parent, ObservedManifest.baseOf(path))
      indexSubpaths(path)
    }
  }
  return {
    coveredLabels,
    entries,
    stats,
    owners,
    childrenByDir,
    subpathsByDir,
    deletedRoots,
    deletedByDir,
    omitted: [...omittedSet].sort(byCodeUnit),
    previousByRecord
  }
}

// Mirror Node's syscall errors. They are classified by code and never printed as designed CLI diagnostics.
class OverlayFsError extends Error implements NodeJS.ErrnoException {
  readonly code: "EIO" | "ENOENT" | "ENOTDIR" | "EINVAL"
  readonly syscall: string
  readonly path: string

  constructor(code: OverlayFsError["code"], syscall: string, path: string) {
    super(`${code}: ${syscall} '${path}'`)
    this.code = code
    this.syscall = syscall
    this.path = path
  }
}

const errnoError = (code: OverlayFsError["code"], syscall: string, path: string): NodeJS.ErrnoException =>
  new OverlayFsError(code, syscall, path)

const syntheticStats = (
  template: NodeFs.Stats | undefined,
  kind: "d" | "f" | "l",
  mode: number,
  nlink: number,
  size: number
): NodeFs.Stats => {
  const fields = {
    mode,
    nlink,
    size,
    isFile: () => kind === "f",
    isDirectory: () => kind === "d",
    isSymbolicLink: () => kind === "l",
    isBlockDevice: () => false,
    isCharacterDevice: () => false,
    isFIFO: () => false,
    isSocket: () => false
  }
  return template === undefined
    ? fields as unknown as NodeFs.Stats
    : Object.assign(Object.create(Object.getPrototypeOf(template)), template, fields)
}

/**
 * Builds a virtual filesystem view over `(baseMeasured, baseIo)` applying `overlay`.
 *
 * @category overlay
 * @since 1.0.0
 */
export const createVirtualView = (
  overlay: Overlay,
  root: string,
  baseMeasured: (path: string) => string,
  baseIo: FileSystemView
): VirtualView => {
  type BaseStat = NodeFs.Stats | "missing" | { readonly error: unknown }
  const statCache = new Map<string, BaseStat>()
  const baseStat = (absPath: string): BaseStat => {
    if (statCache.has(absPath)) return statCache.get(absPath)!
    let result: BaseStat
    try {
      result = baseIo.lstat(absPath)
    } catch (cause) {
      const code = typeof cause === "object" && cause !== null
        ? (cause as { readonly code?: unknown }).code
        : undefined
      result = code === "ENOENT" || code === "ENOTDIR" ? "missing" : { error: cause }
    }
    statCache.set(absPath, result)
    return result
  }
  const isStatError = (stat: BaseStat): stat is { readonly error: unknown } =>
    typeof stat === "object" && stat !== null && "error" in stat
  let templateLoaded = false
  let templateStat: NodeFs.Stats | undefined
  const template = (): NodeFs.Stats | undefined => {
    if (!templateLoaded) {
      templateLoaded = true
      const rootStat = baseStat(root)
      templateStat = rootStat !== "missing" && !isStatError(rootStat) ? rootStat : undefined
    }
    return templateStat
  }
  let failed = false
  const failUnverified: (path: string) => never = (path) => {
    failed = true
    throw errnoError("EIO", "manifest", path)
  }
  const isDeleted = (recPath: string): boolean => {
    if (overlay.deletedRoots.has(recPath)) return true
    for (const anc of ObservedManifest.ancestorsOf(recPath)) if (overlay.deletedRoots.has(anc)) return true
    return false
  }
  // An omitted path also covers its descendants. Index exact names and
  // parents once per view so a lookup costs one pass over the path, even
  // when a producer omitted thousands of entries. Keep the two roots apart.
  const omitted = new Set(overlay.omitted)
  const omittedParents = new Set(overlay.omitted.map(ObservedManifest.parentOf))
  const matchesOmission = (recPath: string, ancestors?: ReadonlyArray<string>): boolean =>
    omitted.size > 0 && (
      omitted.has(recPath) ||
      omitted.has(recPath.startsWith("/") ? "/" : ".") ||
      (ancestors ?? ObservedManifest.ancestorsOf(recPath)).some((parent) => omitted.has(parent))
    )
  const hasOmittedChild = (recDir: string): boolean => omittedParents.has(recDir)
  const checkAncestors = (recPath: string, entryWritten: boolean): "ok" | "absent" | "notdir" | "unverified" => {
    const ancestors = ObservedManifest.ancestorsOf(recPath)
    if (matchesOmission(recPath, ancestors)) return "unverified"
    for (const anc of ancestors) {
      const state = overlay.entries.get(anc)
      if (state !== undefined) {
        if (state === "d") {
          if (!isDeleted(anc)) {
            const bs = baseStat(toAbsPath(anc, root))
            if (isStatError(bs) || (bs !== "missing" && !bs.isDirectory())) return "unverified"
          }
          continue
        }
        return state.startsWith("l:") ? "unverified" : "notdir"
      }
      if (isDeleted(anc)) return "absent"
      if (entryWritten) {
        const bs = baseStat(toAbsPath(anc, root))
        if (bs === "missing" || isStatError(bs) || !bs.isDirectory()) return "unverified"
      }
    }
    return "ok"
  }
  const virtualDirNlink = (recDir: string, absDir: string, baseDir: NodeFs.Stats | undefined): number => {
    const children = overlay.childrenByDir.get(recDir)
    if (baseDir === undefined) {
      const rootStat = template()
      if (rootStat !== undefined && rootStat.nlink < 2) return rootStat.nlink
      let subdirs = 0
      for (const name of children ?? []) {
        if (overlay.entries.get(childRecPath(recDir, name)) === "d") subdirs += 1
      }
      return 2 + subdirs
    }
    if (baseDir.nlink < 2) return baseDir.nlink
    const deleted = overlay.deletedByDir.get(recDir)
    if ((children === undefined || children.size === 0) && (deleted === undefined || deleted.size === 0)) {
      return baseDir.nlink
    }
    const touched = new Set<string>([...(children ?? []), ...(deleted ?? [])])
    let delta = 0
    for (const name of touched) {
      const childRec = childRecPath(recDir, name)
      const childAbs = absDir === "/" ? `/${name}` : `${absDir}/${name}`
      const bs = baseStat(childAbs)
      if (isStatError(bs)) failUnverified(childAbs)
      const wasBaseDir = bs !== "missing" && bs.isDirectory()
      const nowVirtDir = overlay.entries.get(childRec) === "d"
      if (!wasBaseDir && nowVirtDir) delta += 1
      else if (wasBaseDir && !nowVirtDir) delta -= 1
    }
    return baseDir.nlink + delta
  }
  const measure = (absPath: string): string | typeof unverified => {
    const recPath = toRecPath(absPath, root)
    const overlayState = overlay.entries.get(recPath)
    const anc = checkAncestors(recPath, overlayState !== undefined)
    if (anc === "unverified") {
      failed = true
      return unverified
    }
    if (anc !== "ok") return "-"
    const deleted = isDeleted(recPath)
    if (overlayState !== undefined) {
      if (!deleted) {
        const bs = baseStat(absPath)
        if (isStatError(bs) || (bs !== "missing" && (overlayState === "d") !== bs.isDirectory())) {
          failed = true
          return unverified
        }
      }
      return overlayState
    }
    if (deleted) return "-"
    return baseMeasured(absPath)
  }
  const io: FileSystemView = {
    ...(baseIo.mounts === undefined ? {} : { mounts: baseIo.mounts }),
    lstat: (absPath) => {
      const recPath = toRecPath(absPath, root)
      const overlayState = overlay.entries.get(recPath)
      const anc = checkAncestors(recPath, overlayState !== undefined)
      if (anc === "unverified") failUnverified(absPath)
      if (anc === "absent") throw errnoError("ENOENT", "lstat", absPath)
      if (anc === "notdir") throw errnoError("ENOTDIR", "lstat", absPath)
      const deleted = isDeleted(recPath)
      if (overlayState !== undefined) {
        let baseDir: NodeFs.Stats | undefined
        if (!deleted) {
          const bs = baseStat(absPath)
          if (isStatError(bs)) failUnverified(absPath)
          if (bs !== "missing") {
            if ((overlayState === "d") !== bs.isDirectory()) failUnverified(absPath)
            if (bs.isDirectory()) baseDir = bs
          }
        }
        const stat = overlay.stats?.get(recPath)
        if (overlayState === "d") {
          if (hasOmittedChild(recPath)) failUnverified(absPath)
          const nlink = virtualDirNlink(recPath, absPath, baseDir)
          return syntheticStats(baseDir ?? template(), "d", NodeFs.constants.S_IFDIR | (stat?.[0] ?? 0o755), nlink, 0)
        }
        if (overlayState.startsWith("l:")) {
          return syntheticStats(
            template(),
            "l",
            NodeFs.constants.S_IFLNK | (stat?.[0] ?? 0o777),
            stat?.[1] ?? 1,
            Buffer.byteLength(overlayState.slice(2))
          )
        }
        const mode = stat?.[0] ?? (overlayState.endsWith(":x") ? 0o755 : 0o644)
        return syntheticStats(template(), "f", NodeFs.constants.S_IFREG | mode, stat?.[1] ?? 1, 0)
      }
      if (deleted) throw errnoError("ENOENT", "lstat", absPath)
      const bs = baseStat(absPath)
      if (bs === "missing") throw errnoError("ENOENT", "lstat", absPath)
      if (isStatError(bs)) throw bs.error
      if (!bs.isDirectory()) return bs
      if (hasOmittedChild(recPath)) failUnverified(absPath)
      const nlink = virtualDirNlink(recPath, absPath, bs)
      return nlink === bs.nlink ? bs : syntheticStats(bs, "d", bs.mode, nlink, bs.size)
    },
    readdir: (absDir) => {
      const recDir = toRecPath(absDir, root)
      if (hasOmittedChild(recDir)) failUnverified(absDir)
      const overlayState = overlay.entries.get(recDir)
      const anc = checkAncestors(recDir, overlayState !== undefined)
      if (anc === "unverified") failUnverified(absDir)
      if (anc === "absent") throw errnoError("ENOENT", "scandir", absDir)
      if (anc === "notdir") throw errnoError("ENOTDIR", "scandir", absDir)
      const deleted = isDeleted(recDir)
      const added = overlay.childrenByDir.get(recDir)
      if (overlayState !== undefined) {
        if (overlayState !== "d") throw errnoError("ENOTDIR", "scandir", absDir)
        const names = new Set<string>()
        if (!deleted) {
          const bs = baseStat(absDir)
          if (isStatError(bs)) failUnverified(absDir)
          if (bs !== "missing") {
            if (!bs.isDirectory()) failUnverified(absDir)
            for (const name of baseIo.readdir(absDir)) {
              if (!isDeleted(childRecPath(recDir, name))) names.add(name)
            }
          }
        }
        for (const name of added ?? []) names.add(name)
        return [...names]
      }
      if (deleted) throw errnoError("ENOENT", "scandir", absDir)
      const bs = baseStat(absDir)
      if (bs === "missing") throw errnoError("ENOENT", "scandir", absDir)
      if (isStatError(bs)) throw bs.error
      if (!bs.isDirectory()) throw errnoError("ENOTDIR", "scandir", absDir)
      const baseNames = baseIo.readdir(absDir)
      if (added === undefined && !overlay.deletedByDir.has(recDir)) return baseNames
      const names = new Set<string>()
      for (const name of baseNames) if (!isDeleted(childRecPath(recDir, name))) names.add(name)
      for (const name of added ?? []) names.add(name)
      return [...names]
    },
    readlink: (absPath) => {
      const recPath = toRecPath(absPath, root)
      const overlayState = overlay.entries.get(recPath)
      const anc = checkAncestors(recPath, overlayState !== undefined)
      if (anc === "unverified") failUnverified(absPath)
      if (anc === "absent") throw errnoError("ENOENT", "readlink", absPath)
      if (anc === "notdir") throw errnoError("ENOTDIR", "readlink", absPath)
      if (overlayState !== undefined) {
        if (!overlayState.startsWith("l:")) throw errnoError("EINVAL", "readlink", absPath)
        if (!isDeleted(recPath)) {
          const bs = baseStat(absPath)
          if (isStatError(bs) || (bs !== "missing" && bs.isDirectory())) failUnverified(absPath)
        }
        return overlayState.slice(2)
      }
      if (isDeleted(recPath)) throw errnoError("ENOENT", "readlink", absPath)
      return baseIo.readlink(absPath)
    },
    readFile: (absPath) => baseIo.readFile(absPath),
    head: (absPath, length) => baseIo.head(absPath, length),
    ...(baseIo.digest === undefined ? {} : { digest: baseIo.digest })
  }
  const hasDescendant = (recPath: string): boolean => {
    const below = overlay.subpathsByDir.get(recPath)
    return below !== undefined && below.size > 0
  }
  const onlyUnchangedOwners = (recPath: string, expectedByLabel: ReadonlyMap<string, string>): boolean => {
    const stack = [recPath]
    for (let index = 0; index < stack.length; index += 1) {
      const current = stack[index]!
      const owner = overlay.owners.get(current)
      if (owner !== undefined) {
        const expected = expectedByLabel.get(owner[0])
        if (expected === undefined || !owner[1].has(expected)) return false
      }
      const below = overlay.subpathsByDir.get(current)
      if (below !== undefined) { for (const child of below) stack.push(child) }
    }
    return true
  }
  return {
    measure,
    io,
    hasEntry: (recPath) => overlay.entries.has(recPath),
    hasDescendant,
    isDeleted,
    isOmitted: (recPath) => matchesOmission(recPath),
    unverified: () => failed,
    previousState: (label, id, recPath) => overlay.previousByRecord.get(`${label}\0${id}`)?.entries.get(recPath),
    onlyUnchangedOwners
  }
}
