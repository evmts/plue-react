/**
 * Classify changes to module syntax.
 *
 * @since 1.0.0
 */

import { isAnalyzableCodeFile } from "./Lexer.ts"
import { compareText, CONFIG_FILE_PATTERN, isDocsFile } from "./Paths.ts"
import { analyzeModuleSyntax, type ModuleDependencySyntax, type SyntaxExport } from "./Syntax.ts"

/**
 * Semantic classification of one changed file obtained by diffing its `before`
 * and `after` syntax trees.
 *
 * @category models
 * @since 1.0.0
 */
export interface FileSemanticDiff {
  readonly path: string
  readonly changedLines: number
  readonly commentOrFormatOnly: boolean
  readonly typeOnlyChange: boolean
  readonly exportedSignatureChanged: boolean
  readonly runtimeBodyChanged: boolean
  readonly changedExportNames: ReadonlyArray<string>
  readonly isCode: boolean
  readonly isDocs: boolean
  readonly isConfig: boolean
}

/**
 * Compute approximate changed line count (added + deleted) using trimmed
 * common prefix/suffix and multiset line differences in O(lines) time.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const countChangedLines = (beforeText: string | undefined, afterText: string | undefined): number => {
  if (beforeText === afterText) return 0
  const a = beforeText === undefined || beforeText === "" ? [] : beforeText.split("\n")
  const b = afterText === undefined || afterText === "" ? [] : afterText.split("\n")
  let start = 0
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1
  let endA = a.length - 1
  let endB = b.length - 1
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1
    endB -= 1
  }
  const counts = new Map<string, number>()
  for (let idx = start; idx <= endA; idx++) counts.set(a[idx]!, (counts.get(a[idx]!) ?? 0) + 1)
  let unchanged = 0
  for (let idx = start; idx <= endB; idx++) {
    const line = b[idx]!
    const prev = counts.get(line) ?? 0
    if (prev > 0) {
      unchanged += 1
      counts.set(line, prev - 1)
    }
  }
  const midA = Math.max(0, endA - start + 1)
  const midB = Math.max(0, endB - start + 1)
  return (midA - unchanged) + (midB - unchanged)
}

/**
 * Return the new syntax together with the semantic diff for cache reuse.
 * @private
 * @since 1.0.0
 */
export const diffModuleSyntaxInternal = (
  path: string,
  beforeText: string | undefined,
  afterText: string | undefined,
  explicitChangedLines?: number
): { readonly diff: FileSemanticDiff; readonly afterSyntax?: ModuleDependencySyntax | undefined } => {
  const changedLines = explicitChangedLines ?? countChangedLines(beforeText, afterText)
  const isCode = isAnalyzableCodeFile(path)
  const isDocs = isDocsFile(path)
  const isConfig = CONFIG_FILE_PATTERN.test(path)

  if (!isCode) {
    return {
      diff: {
        path,
        changedLines,
        commentOrFormatOnly: false,
        typeOnlyChange: false,
        exportedSignatureChanged: false,
        runtimeBodyChanged: !isDocs,
        changedExportNames: [],
        isCode: false,
        isDocs,
        isConfig
      }
    }
  }

  const before = beforeText === undefined ? undefined : analyzeModuleSyntax(beforeText)
  const after = afterText === undefined ? undefined : analyzeModuleSyntax(afterText)

  if (before !== undefined && after !== undefined && before.normalizedCode === after.normalizedCode) {
    return {
      diff: {
        path,
        changedLines,
        commentOrFormatOnly: true,
        typeOnlyChange: false,
        exportedSignatureChanged: false,
        runtimeBodyChanged: false,
        changedExportNames: [],
        isCode: true,
        isDocs: false,
        isConfig
      },
      afterSyntax: { imports: after.imports, hasOpenImport: after.hasOpenImport }
    }
  }

  const changedExports = new Set<string>()
  let exportedSignatureChanged = false
  const beforeExports = before?.exports ?? new Map<string, SyntaxExport>()
  const afterExports = after?.exports ?? new Map<string, SyntaxExport>()
  const allNames = new Set<string>([...beforeExports.keys(), ...afterExports.keys()])

  for (const name of allNames) {
    const prev = beforeExports.get(name)
    const next = afterExports.get(name)
    if (prev === undefined || next === undefined) {
      changedExports.add(name)
      exportedSignatureChanged = true
      continue
    }
    if (prev.kind !== next.kind || prev.signature !== next.signature) {
      changedExports.add(name)
      exportedSignatureChanged = true
    } else if (prev.body !== next.body) {
      changedExports.add(name)
    }
  }

  const typeOnlyChange = before !== undefined && after !== undefined &&
    before.runtimeFingerprint === after.runtimeFingerprint
  const runtimeBodyChanged = !typeOnlyChange

  return {
    diff: {
      path,
      changedLines,
      commentOrFormatOnly: false,
      typeOnlyChange,
      exportedSignatureChanged,
      runtimeBodyChanged,
      changedExportNames: [...changedExports].sort(compareText),
      isCode: true,
      isDocs: false,
      isConfig
    },
    ...(after === undefined ? {} : { afterSyntax: { imports: after.imports, hasOpenImport: after.hasOpenImport } })
  }
}

/**
 * Diff one file's `beforeText` and `afterText` into structured AST/syntax
 * change semantics.
 *
 * @category impact
 * @since 1.0.0
 * @throws {never}
 */
export const diffModuleSyntax = (
  path: string,
  beforeText: string | undefined,
  afterText: string | undefined,
  explicitChangedLines?: number
): FileSemanticDiff => diffModuleSyntaxInternal(path, beforeText, afterText, explicitChangedLines).diff
