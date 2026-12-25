/**
 * Approach B, part 2: find every declaration that can meet a query without
 * comparing the query with all of them.
 *
 * Today's `EffectCandidates` keeps one trie position per literal path and tree
 * and puts every glob in a list compared with everything. The largest plan it
 * accepts for packages that each read one glob and write another has 408 of
 * them. This trie holds wildcard and `**` edges too, and answers a query by
 * walking the query pattern and the trie together. The owners are exact.
 */
import type * as FileSet from "@smthrs/plan/FileSet"
import { compile, segmentsMeet } from "./pathLanguage.ts"

type Single = Parameters<typeof segmentsMeet>[0]

interface Branch {
  readonly id: number
  readonly literals: Map<string, readonly [Single, Branch]>
  readonly wildcards: Map<string, readonly [Single, Branch]>
  /** Entered by a `**` edge: it consumes any number of segments. */
  readonly loops: boolean
  deep: Branch | undefined
  readonly owners: Set<number>
}

/** The same shape as `EffectCandidates.make`, so the published compiler accepts it. */
export const make = (produced: ReadonlyArray<ReadonlyArray<FileSet.Entry>>) => {
  let count = 0
  const branch = (loops: boolean): Branch => ({
    id: count++,
    literals: new Map(),
    wildcards: new Map(),
    loops,
    deep: undefined,
    owners: new Set()
  })
  const root = branch(false)
  produced.forEach((entries, owner) => {
    for (const entry of entries) {
      for (const pattern of compile(entry)) {
        let at = root
        for (const segment of pattern) {
          if (segment.kind === "deep") at = at.deep ??= branch(true)
          else {
            const edges = segment.kind === "literal" ? at.literals : at.wildcards
            const label = segment.kind === "literal" ? segment.text : segment.id
            const known = edges.get(label)
            if (known !== undefined) at = known[1]
            else {
              const next = branch(false)
              edges.set(label, [segment, next])
              at = next
            }
          }
        }
        at.owners.add(owner)
      }
    }
  })

  return (entries: ReadonlyArray<FileSet.Entry>): ReadonlyArray<number> => {
    const found = new Set<number>()
    for (const entry of entries) {
      for (const pattern of compile(entry)) {
        const width = pattern.length + 1
        const seen = new Set<number>()
        const stack: Array<readonly [Branch, number]> = []
        const visit = (at: Branch, position: number) => {
          const state = at.id * width + position
          if (seen.has(state)) return
          seen.add(state)
          stack.push([at, position])
        }
        visit(root, 0)
        while (stack.length > 0) {
          const [at, position] = stack.pop()!
          if (at.deep !== undefined) visit(at.deep, position)
          const segment = pattern[position]
          if (segment === undefined) {
            for (const owner of at.owners) found.add(owner)
            continue
          }
          if (segment.kind === "deep") {
            visit(at, position + 1)
            for (const [, next] of at.literals.values()) visit(next, position)
            for (const [, next] of at.wildcards.values()) visit(next, position)
            continue
          }
          if (at.loops) visit(at, position + 1)
          if (segment.kind === "literal") {
            const next = at.literals.get(segment.text)
            if (next !== undefined) visit(next[1], position + 1)
          } else {
            for (const [edge, next] of at.literals.values()) if (segmentsMeet(segment, edge)) visit(next, position + 1)
          }
          for (const [edge, next] of at.wildcards.values()) if (segmentsMeet(segment, edge)) visit(next, position + 1)
        }
      }
    }
    // Declaration order decides annotations, conflict precedence and messages.
    return Array.from(found).sort((left, right) => left - right)
  }
}
