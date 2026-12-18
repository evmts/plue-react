/**
 * Non-authoritative comparison between authoritative kernel-recorder
 * observation records (`smthrs-observe` / `strace`) and SFS shadow observation
 * journals (`sfs-shadow-journal/1`).
 *
 * Shadow SFS journals NEVER grant cache hits, NEVER seal records, and NEVER
 * replace kernel observation until proven end-to-end. This module only measures
 * agreement and divergence for diagnostics when `SMTHRS_SFS=shadow` is opted in.
 *
 * @since 1.0.0
 */

import type { SfsWorkspace } from "@smthrs/sandbox"
import type * as ObservedReads from "./ObservedReads.ts"
import { byCodeUnit } from "./Text.ts"

/**
 * Result of comparing an authoritative kernel observation record against a
 * non-authoritative SFS shadow journal for the same workspace view.
 *
 * @category models
 * @since 1.0.0
 */
export interface ShadowComparison {
  readonly authoritative: false
  readonly viewId: string
  readonly kernelInsideMountCount: number
  readonly kernelOutsideMountCount: number
  readonly shadowPathCount: number
  readonly missedInsideMount: ReadonlyArray<string>
  readonly shadowOnly: ReadonlyArray<string>
  readonly incomplete: boolean
  readonly overflowReason?: string | undefined
  readonly matchesInsideMount: boolean
}

const normalizeRelative = (path: string): string => {
  let out = path.replaceAll("\\", "/")
  while (out.startsWith("./")) out = out.slice(2)
  while (out.length > 1 && out.endsWith("/")) out = out.slice(0, -1)
  return out === "." ? "" : out
}

const normalizeShadowPath = (path: string): string => {
  let out = path.replaceAll("\\", "/")
  while (out.startsWith("/")) out = out.slice(1)
  return normalizeRelative(out)
}

/**
 * Partitions the paths recorded by the authoritative kernel recorder into
 * inside-mount (workspace-relative) and outside-mount (absolute host/machine)
 * sets.
 *
 * @category analysis
 * @since 1.0.0
 */
export const coverageOf = (
  record: ObservedReads.Record
): { readonly inside: ReadonlySet<string>; readonly outside: ReadonlySet<string> } => {
  const inside = new Set<string>()
  const outside = new Set<string>()
  const add = (raw: string): void => {
    if (raw.startsWith("/")) outside.add(raw)
    else inside.add(normalizeRelative(raw))
  }
  for (const row of record.reads) add(row[0])
  for (const row of record.lists) add(row[0])
  for (const row of record.links ?? []) add(row[0])
  for (const row of record.given ?? []) add(row[0])
  for (const row of record.stats ?? []) add(row[0])
  return { inside, outside }
}

/**
 * Compares inside-mount paths observed by the kernel recorder against paths
 * seen in a non-authoritative SFS shadow journal.
 *
 * Outside-mount reads (host binaries, shared libraries, `/smthrs-machine/home`,
 * `/tmp`) are counted separately because a workspace filesystem mount cannot
 * observe paths outside its mount root.
 *
 * @category analysis
 * @since 1.0.0
 */
export const compareShadowEvidence = (
  record: ObservedReads.Record,
  journal: SfsWorkspace.ShadowJournal
): ShadowComparison => {
  const { inside, outside } = coverageOf(record)
  const shadowPaths = new Set<string>()
  for (const event of journal.events) {
    shadowPaths.add(normalizeShadowPath(event.path))
  }
  const missedInsideMount = [...inside].filter((path) => !shadowPaths.has(path)).sort(byCodeUnit)
  const shadowOnly = [...shadowPaths].filter((path) => !inside.has(path)).sort(byCodeUnit)
  const incomplete = journal.incomplete === true
  return {
    authoritative: false,
    viewId: journal.viewId,
    kernelInsideMountCount: inside.size,
    kernelOutsideMountCount: outside.size,
    shadowPathCount: shadowPaths.size,
    missedInsideMount,
    shadowOnly,
    incomplete,
    ...(journal.overflowReason === undefined ? {} : { overflowReason: journal.overflowReason }),
    matchesInsideMount: !incomplete && missedInsideMount.length === 0
  }
}

/**
 * Formats a concise single-line log note summarizing a shadow comparison.
 *
 * @category rendering
 * @since 1.0.0
 */
export const formatComparisonLine = (label: string, comparison: ShadowComparison): string => {
  const missedPreview = comparison.missedInsideMount.length === 0
    ? ""
    : ` [${comparison.missedInsideMount.slice(0, 8).join(", ")}${
      comparison.missedInsideMount.length > 8 ? ` (+${comparison.missedInsideMount.length - 8} more)` : ""
    }]`
  const overflow = comparison.overflowReason === undefined ? "" : ` overflow=${comparison.overflowReason}`
  return `${label}  sfs-shadow (non-authoritative): view=${comparison.viewId} ` +
    `inside=${comparison.kernelInsideMountCount} outside=${comparison.kernelOutsideMountCount} ` +
    `shadow=${comparison.shadowPathCount} missed=${comparison.missedInsideMount.length} ` +
    `incomplete=${comparison.incomplete}${overflow}${missedPreview}`
}
