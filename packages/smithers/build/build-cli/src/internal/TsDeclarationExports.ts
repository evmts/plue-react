/**
 * TypeScript 7 syntax-only extraction of producer declaration export
 * fingerprints and soundness hazards for shadow-only evaluation.
 *
 * Parses normalized `.d.{ts,mts,cts}` declaration units through
 * {@link parseModules} (no real filesystem access) and explicitly records
 * producer-side TypeScript soundness hazards — star re-exports, external
 * re-exports, ambient scripts, `declare global`, `declare module`
 * augmentations, triple-slash directives, `export =`, and UMD globals — so
 * shadow evaluation always fails closed whenever a simple import-name filter
 * would be unsound.
 *
 * @since 1.0.0
 * @private
 */

import * as NodePath from "node:path"
import * as ts from "typescript-7/unstable/ast"
import { parseModules } from "./ParseModule.ts"
import { byCodeUnit } from "./Text.ts"
import { hashInjective, normalizeWorkspaceRel } from "./TsDeclarationManifest.ts"
import { normalizeDeclarationText } from "./TsDeclarationSurface.ts"

/**
 * Format tag embedded in every extracted declaration export surface digest.
 *
 * @category constants
 * @since 1.0.0
 */
export const declarationExportSurfaceFormat = "smthrs-dts-export-surface/1"

/**
 * Soundness hazards detected in producer declaration files that make naive
 * named-export filtering unsafe.
 *
 * @category models
 * @since 1.0.0
 */
export type DeclarationSurfaceHazardKind =
  | "ambient-script-declaration"
  | "ambient-global-block"
  | "module-augmentation"
  | "triple-slash-reference"
  | "umd-global-namespace"
  | "export-equals"
  | "star-reexport"
  | "namespace-reexport"
  | "external-reexport"
  | "unresolved-reexport"

/**
 * One producer declaration soundness hazard.
 *
 * @category models
 * @since 1.0.0
 */
export interface DeclarationSurfaceHazard {
  readonly kind: DeclarationSurfaceHazardKind
  readonly file: string
  readonly detail: string
}

/**
 * One external or unresolved import referenced inside an exported symbol's
 * declaration closure.
 *
 * @category models
 * @since 1.0.0
 */
export interface ReferencedExportImport {
  readonly specifier: string
  readonly importedName: string
}

/**
 * Fingerprinted declaration slice for one exported name in a declaration file.
 *
 * @category models
 * @since 1.0.0
 */
export interface ExportFingerprint {
  readonly name: string
  readonly digest: string
  readonly merged: boolean
  readonly referencedImports: ReadonlyArray<ReferencedExportImport>
}

/**
 * Extracted named-export surface for one `.d.{ts,mts,cts}` declaration file.
 *
 * @category models
 * @since 1.0.0
 */
export interface ModuleExportSurface {
  readonly path: string
  readonly isModule: boolean
  readonly exports: Readonly<Record<string, ExportFingerprint>>
  readonly starReexports: ReadonlyArray<string>
  readonly hazards: ReadonlyArray<DeclarationSurfaceHazard>
}

/**
 * Extracted named-export surface across every declaration file of a producer.
 *
 * @category models
 * @since 1.0.0
 */
export interface DeclarationExportSurface {
  readonly format: typeof declarationExportSurfaceFormat
  readonly modules: Readonly<Record<string, ModuleExportSurface>>
  readonly hazards: ReadonlyArray<DeclarationSurfaceHazard>
}

interface ParsedDeclEntry {
  readonly text: string
  readonly ids: ReadonlyArray<string>
  readonly inlineImports: ReadonlyArray<ReferencedExportImport>
  readonly exported: boolean
}

interface ParsedImportBinding {
  readonly specifier: string
  readonly importedName: string
  readonly stmtText: string
}

interface ParsedModuleInfo {
  readonly path: string
  readonly isModule: boolean
  readonly importsByLocal: ReadonlyMap<string, ParsedImportBinding>
  readonly declarationsByName: ReadonlyMap<string, ReadonlyArray<ParsedDeclEntry>>
  readonly directExportNames: ReadonlySet<string>
  readonly localReexports: ReadonlyMap<string, ReadonlyArray<{ readonly localName: string; readonly stmtText: string }>>
  readonly moduleReexports: ReadonlyMap<
    string,
    ReadonlyArray<{ readonly specifier: string; readonly importedName: string; readonly stmtText: string }>
  >
  readonly starReexports: ReadonlyArray<string>
  readonly hazards: Array<DeclarationSurfaceHazard>
}

/**
 * Extracts literal string text from a TypeScript string or untemplated
 * template literal node.
 *
 * @category declarations
 * @since 1.0.0
 */
export const literalStringOf = (node: ts.Node): string | undefined =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node) ? node.text : undefined

/**
 * Deduplicates and deterministically sorts hazard records by file, kind, and
 * detail text.
 *
 * @category declarations
 * @since 1.0.0
 */
export const dedupeHazards = <T extends { readonly kind: string; readonly file: string }>(
  hazards: ReadonlyArray<T>,
  detailOf: (item: T) => string
): ReadonlyArray<T> => {
  const byKey = new Map<string, T>()
  for (const item of hazards) {
    const key = `${item.file}\u0000${item.kind}\u0000${detailOf(item)}`
    if (!byKey.has(key)) byKey.set(key, item)
  }
  return [...byKey.keys()].sort(byCodeUnit).map((key) => byKey.get(key)!)
}

const modifiersOf = (stmt: ts.Node): ReadonlyArray<ts.Node> => {
  const raw = (stmt as { readonly modifiers?: unknown }).modifiers
  return Array.isArray(raw) ? (raw as ReadonlyArray<ts.Node>) : []
}

const hasExportModifier = (stmt: ts.Node): boolean =>
  modifiersOf(stmt).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)

const hasDefaultModifier = (stmt: ts.Node, source: ts.SourceFile): boolean =>
  modifiersOf(stmt).some((modifier) => modifier.getText(source) === "default")

const declarationNameOf = (node: ts.Node): string | undefined =>
  (node as { readonly name?: ts.Identifier | undefined }).name?.text

const hasTopLevelModuleSyntax = (source: ts.SourceFile): boolean => {
  for (const stmt of source.statements) {
    if (
      ts.isImportDeclaration(stmt) ||
      ts.isExportDeclaration(stmt) ||
      ts.isExportAssignment(stmt) ||
      ts.isImportEqualsDeclaration(stmt) ||
      hasExportModifier(stmt) ||
      /^export\s+as\s+namespace\b/.test(stmt.getText(source).trim())
    ) {
      return true
    }
  }
  return false
}

const collectIdsAndInlineImports = (
  rootNode: ts.Node,
  source: ts.SourceFile
): { readonly ids: ReadonlyArray<string>; readonly inlineImports: ReadonlyArray<ReferencedExportImport> } => {
  const ids = new Set<string>()
  const inlineImports: Array<ReferencedExportImport> = []
  const walk = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      ids.add(node.text)
    } else if (ts.isImportTypeNode(node)) {
      const specifier = ts.isLiteralTypeNode(node.argument) ? literalStringOf(node.argument.literal) : undefined
      if (specifier !== undefined) {
        const qualified = /\)\s*\.\s*([A-Za-z_$][A-Za-z0-9_$]*)/.exec(node.getText(source))
        inlineImports.push({ specifier, importedName: qualified === null ? "*" : qualified[1]! })
      }
    }
    node.forEachChild(walk)
  }
  walk(rootNode)
  return { ids: [...ids].sort(byCodeUnit), inlineImports }
}

const pushMapList = <V>(map: Map<string, Array<V>>, key: string, value: V): void => {
  const existing = map.get(key)
  if (existing === undefined) map.set(key, [value])
  else existing.push(value)
}

const pushDecl = (
  map: Map<string, Array<ParsedDeclEntry>>,
  name: string,
  text: string,
  scanned: { readonly ids: ReadonlyArray<string>; readonly inlineImports: ReadonlyArray<ReferencedExportImport> },
  exported: boolean
): void => pushMapList(map, name, { text, ids: scanned.ids, inlineImports: scanned.inlineImports, exported })

interface VariableDeclInfo {
  readonly name: string
  readonly text: string
  readonly ids: ReadonlyArray<string>
  readonly inlineImports: ReadonlyArray<ReferencedExportImport>
}

const collectVariableDecls = (stmt: ts.Node, source: ts.SourceFile): ReadonlyArray<VariableDeclInfo> => {
  const found: Array<VariableDeclInfo> = []
  const walk = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node)) {
      if (ts.isIdentifier(node.name)) {
        const scanned = collectIdsAndInlineImports(node, source)
        found.push({
          name: node.name.text,
          text: node.getText(source).trim(),
          ids: scanned.ids,
          inlineImports: scanned.inlineImports
        })
      }
      return
    }
    node.forEachChild(walk)
  }
  stmt.forEachChild(walk)
  return found
}

const relativeDtsCandidates = (fromPath: string, specifier: string): ReadonlyArray<string> => {
  const baseDir = NodePath.posix.dirname(fromPath)
  const raw = NodePath.posix.normalize(baseDir === "." ? specifier : `${baseDir}/${specifier}`)
  if (raw === ".." || raw.startsWith("../")) return []
  const mapped: Array<string> = []
  if (raw.endsWith(".js")) mapped.push(`${raw.slice(0, -3)}.d.ts`)
  else if (raw.endsWith(".mjs")) mapped.push(`${raw.slice(0, -4)}.d.mts`, `${raw.slice(0, -4)}.d.ts`)
  else if (raw.endsWith(".cjs")) mapped.push(`${raw.slice(0, -4)}.d.cts`, `${raw.slice(0, -4)}.d.ts`)
  else mapped.push(raw, `${raw}.d.ts`, `${raw}.d.mts`, `${raw}.d.cts`, `${raw}/index.d.ts`)
  return mapped
}

const resolveRelativeDts = (
  fromPath: string,
  specifier: string,
  modules: ReadonlyMap<string, ParsedModuleInfo>
): string | undefined => {
  for (const candidate of relativeDtsCandidates(fromPath, specifier)) {
    if (modules.has(candidate)) return candidate
  }
  return undefined
}

const parseSingleDeclarationModule = (path: string, source: ts.SourceFile): ParsedModuleInfo => {
  const hazards: Array<DeclarationSurfaceHazard> = []
  for (const ref of source.referencedFiles) {
    hazards.push({ kind: "triple-slash-reference", file: path, detail: `path:${ref.fileName}` })
  }
  for (const ref of source.typeReferenceDirectives) {
    hazards.push({ kind: "triple-slash-reference", file: path, detail: `types:${ref.fileName}` })
  }
  for (const ref of source.libReferenceDirectives) {
    hazards.push({ kind: "triple-slash-reference", file: path, detail: `lib:${ref.fileName}` })
  }
  const isModule = hasTopLevelModuleSyntax(source)
  if (!isModule && source.statements.length > 0) {
    hazards.push({ kind: "ambient-script-declaration", file: path, detail: "non-module declaration file" })
  }

  const importsByLocal = new Map<string, ParsedImportBinding>()
  const declarationsByName = new Map<string, Array<ParsedDeclEntry>>()
  const directExportNames = new Set<string>()
  const localReexports = new Map<string, Array<{ readonly localName: string; readonly stmtText: string }>>()
  const moduleReexports = new Map<
    string,
    Array<{ readonly specifier: string; readonly importedName: string; readonly stmtText: string }>
  >()
  const starReexports: Array<string> = []

  for (const stmt of source.statements) {
    const stmtText = stmt.getText(source).trim()
    if (ts.isImportDeclaration(stmt)) {
      const clause = stmt.importClause
      const specifier = literalStringOf(stmt.moduleSpecifier)
      if (clause !== undefined && specifier !== undefined) {
        if (clause.name !== undefined) {
          importsByLocal.set(clause.name.text, { specifier, importedName: "default", stmtText })
        }
        if (clause.namedBindings !== undefined) {
          if (ts.isNamedImports(clause.namedBindings)) {
            for (const element of clause.namedBindings.elements) {
              const importedName = element.propertyName === undefined ? element.name.text : element.propertyName.text
              importsByLocal.set(element.name.text, { specifier, importedName, stmtText })
            }
          } else {
            importsByLocal.set(clause.namedBindings.name.text, { specifier, importedName: "*", stmtText })
          }
        }
      }
      continue
    }
    if (ts.isImportEqualsDeclaration(stmt)) {
      const specifier = ts.isExternalModuleReference(stmt.moduleReference)
        ? literalStringOf(stmt.moduleReference.expression)
        : undefined
      if (specifier !== undefined) {
        importsByLocal.set(stmt.name.text, { specifier, importedName: "*", stmtText })
      }
      continue
    }
    if (ts.isModuleDeclaration(stmt)) {
      if (ts.isStringLiteral(stmt.name)) {
        hazards.push({ kind: "module-augmentation", file: path, detail: stmt.name.text })
      } else if (/^declare\s+global\b/.test(stmtText)) {
        hazards.push({ kind: "ambient-global-block", file: path, detail: "declare global" })
      } else {
        const exported = hasExportModifier(stmt)
        pushDecl(declarationsByName, stmt.name.text, stmtText, collectIdsAndInlineImports(stmt, source), exported)
        if (exported) directExportNames.add(stmt.name.text)
      }
      continue
    }
    if (/^export\s+as\s+namespace\b/.test(stmtText)) {
      hazards.push({ kind: "umd-global-namespace", file: path, detail: stmtText })
      continue
    }
    if (ts.isExportAssignment(stmt)) {
      if (/^export\s*=/.test(stmtText)) {
        hazards.push({ kind: "export-equals", file: path, detail: stmtText })
      } else {
        pushDecl(declarationsByName, "default", stmtText, collectIdsAndInlineImports(stmt, source), true)
        directExportNames.add("default")
      }
      continue
    }
    if (ts.isExportDeclaration(stmt)) {
      const specifier = stmt.moduleSpecifier === undefined ? undefined : literalStringOf(stmt.moduleSpecifier)
      const clause = stmt.exportClause
      if (specifier === undefined) {
        if (clause !== undefined && ts.isNamedExports(clause)) {
          for (const element of clause.elements) {
            const exportedName = element.name.text
            const localName = element.propertyName === undefined ? element.name.text : element.propertyName.text
            directExportNames.add(exportedName)
            pushMapList(localReexports, exportedName, { localName, stmtText })
          }
        }
      } else if (clause === undefined) {
        starReexports.push(specifier)
        hazards.push({ kind: "star-reexport", file: path, detail: specifier })
      } else if (ts.isNamedExports(clause)) {
        for (const element of clause.elements) {
          const exportedName = element.name.text
          const importedName = element.propertyName === undefined ? element.name.text : element.propertyName.text
          directExportNames.add(exportedName)
          pushMapList(moduleReexports, exportedName, { specifier, importedName, stmtText })
        }
      } else {
        const nsName = clause.name.text
        hazards.push({ kind: "namespace-reexport", file: path, detail: `${nsName} from ${specifier}` })
        directExportNames.add(nsName)
        pushMapList(moduleReexports, nsName, { specifier, importedName: "*", stmtText })
      }
      continue
    }

    const exported = hasExportModifier(stmt)
    const isDefault = exported && hasDefaultModifier(stmt, source)
    const varDecls = collectVariableDecls(stmt, source)
    if (varDecls.length > 0) {
      const prefix = stmtText.slice(0, stmtText.indexOf(varDecls[0]!.text)).trim()
      for (const decl of varDecls) {
        const text = varDecls.length === 1 ? stmtText : `${prefix} ${decl.text};`
        pushMapList(declarationsByName, decl.name, { text, ids: decl.ids, inlineImports: decl.inlineImports, exported })
        if (exported) directExportNames.add(decl.name)
      }
      continue
    }
    const name = declarationNameOf(stmt)
    const scanned = collectIdsAndInlineImports(stmt, source)
    if (isDefault) {
      pushDecl(declarationsByName, "default", stmtText, scanned, true)
      directExportNames.add("default")
      if (name !== undefined) pushDecl(declarationsByName, name, stmtText, scanned, false)
    } else if (name !== undefined) {
      pushDecl(declarationsByName, name, stmtText, scanned, exported)
      if (exported) directExportNames.add(name)
    }
  }

  return {
    path,
    isModule,
    importsByLocal,
    declarationsByName,
    directExportNames,
    localReexports,
    moduleReexports,
    starReexports: [...new Set(starReexports)].sort(byCodeUnit),
    hazards
  }
}

/**
 * Extracts per-export fingerprints (including same-file declaration merging,
 * local unexported helper closures, and intra-package relative re-exports) and
 * soundness hazards across a producer's `.d.{ts,mts,cts}` declaration files.
 *
 * @category declarations
 * @since 1.0.0
 */
export const extractDeclarationExportSurface = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>
): DeclarationExportSurface => {
  const normalized = files
    .map((file) => ({ path: normalizeWorkspaceRel(file.path), text: normalizeDeclarationText(file.text) }))
    .sort((left, right) => byCodeUnit(left.path, right.path))
  if (normalized.length === 0) {
    return { format: declarationExportSurfaceFormat, modules: {}, hazards: [] }
  }
  const sources = parseModules(normalized)
  const parsedByPath = new Map<string, ParsedModuleInfo>()
  for (let index = 0; index < normalized.length; index += 1) {
    const entry = normalized[index]!
    parsedByPath.set(entry.path, parseSingleDeclarationModule(entry.path, sources[index]!))
  }

  const resolvedCache = new Map<string, ExportFingerprint>()
  const resolveExport = (
    modulePath: string,
    exportName: string,
    visiting: Set<string>
  ): ExportFingerprint => {
    const cacheKey = `${modulePath}#${exportName}`
    const cached = resolvedCache.get(cacheKey)
    if (cached !== undefined) return cached
    const mod = parsedByPath.get(modulePath)!
    if (visiting.has(cacheKey)) {
      mod.hazards.push({ kind: "unresolved-reexport", file: modulePath, detail: `cycle:${exportName}` })
      return { name: exportName, digest: hashInjective({ cycle: cacheKey }), merged: false, referencedImports: [] }
    }
    visiting.add(cacheKey)

    const directDecls = (mod.declarationsByName.get(exportName) ?? []).filter((entry) => entry.exported)
    const localReex = mod.localReexports.get(exportName) ?? []
    const moduleReex = mod.moduleReexports.get(exportName) ?? []
    const directTexts: Array<string> = directDecls.map((entry) => entry.text)
    const closureTexts: Array<string> = []
    const resolvedTargets: Array<{
      readonly targetPath: string
      readonly importedName: string
      readonly digest: string
    }> = []
    const referencedImports: Array<ReferencedExportImport> = []
    const queue: Array<string> = []
    const seenLocal = new Set<string>()

    const recordExternalOrRelativeRef = (specifier: string, importedName: string, fromReexport: boolean): void => {
      if (specifier.startsWith(".") && importedName !== "*") {
        const targetPath = resolveRelativeDts(modulePath, specifier, parsedByPath)
        if (targetPath !== undefined && parsedByPath.get(targetPath)!.directExportNames.has(importedName)) {
          const targetFp = resolveExport(targetPath, importedName, visiting)
          resolvedTargets.push({ targetPath, importedName, digest: targetFp.digest })
          referencedImports.push(...targetFp.referencedImports)
          return
        }
        if (fromReexport) {
          mod.hazards.push({ kind: "unresolved-reexport", file: modulePath, detail: `${specifier}#${importedName}` })
        }
        referencedImports.push({ specifier, importedName })
        return
      }
      if (fromReexport && importedName !== "*") {
        mod.hazards.push({ kind: "external-reexport", file: modulePath, detail: `${specifier}#${importedName}` })
      }
      referencedImports.push({ specifier, importedName })
    }

    for (const decl of directDecls) {
      queue.push(...decl.ids)
      for (const inlineImp of decl.inlineImports) {
        recordExternalOrRelativeRef(inlineImp.specifier, inlineImp.importedName, false)
      }
    }
    for (const row of localReex) {
      directTexts.push(row.stmtText)
      queue.push(row.localName)
    }
    for (const row of moduleReex) {
      directTexts.push(row.stmtText)
      recordExternalOrRelativeRef(row.specifier, row.importedName, true)
    }

    while (queue.length > 0) {
      const ident = queue.pop()!
      if (seenLocal.has(ident)) continue
      seenLocal.add(ident)
      const imported = mod.importsByLocal.get(ident)
      if (imported !== undefined) {
        closureTexts.push(imported.stmtText)
        recordExternalOrRelativeRef(imported.specifier, imported.importedName, false)
      }
      const localDecls = mod.declarationsByName.get(ident)
      if (localDecls !== undefined) {
        for (const decl of localDecls) {
          if (ident === exportName && decl.exported) continue
          closureTexts.push(decl.text)
          queue.push(...decl.ids)
          for (const inlineImp of decl.inlineImports) {
            recordExternalOrRelativeRef(inlineImp.specifier, inlineImp.importedName, false)
          }
        }
      }
    }

    const dedupedRefs = dedupeHazards(
      referencedImports.map((ref) => ({ kind: ref.importedName, file: ref.specifier, ref })),
      () => ""
    ).map((entry) => entry.ref)
    const merged = directDecls.length + localReex.length + moduleReex.length > 1
    const digest = hashInjective({
      format: declarationExportSurfaceFormat,
      exportName,
      directTexts,
      closureTexts: [...new Set(closureTexts)].sort(byCodeUnit),
      resolvedTargets: resolvedTargets.sort((left, right) =>
        byCodeUnit(`${left.targetPath}#${left.importedName}`, `${right.targetPath}#${right.importedName}`)
      ),
      referencedImports: dedupedRefs
    })
    visiting.delete(cacheKey)
    const fp: ExportFingerprint = { name: exportName, digest, merged, referencedImports: dedupedRefs }
    resolvedCache.set(cacheKey, fp)
    return fp
  }

  const modules: Record<string, ModuleExportSurface> = {}
  const allHazards: Array<DeclarationSurfaceHazard> = []
  for (const [modulePath, mod] of parsedByPath) {
    const exportsMap: Record<string, ExportFingerprint> = {}
    for (const exportName of [...mod.directExportNames].sort(byCodeUnit)) {
      exportsMap[exportName] = resolveExport(modulePath, exportName, new Set())
    }
    const moduleHazards = dedupeHazards(mod.hazards, (item) => item.detail)
    allHazards.push(...moduleHazards)
    modules[modulePath] = {
      path: modulePath,
      isModule: mod.isModule,
      exports: exportsMap,
      starReexports: mod.starReexports,
      hazards: moduleHazards
    }
  }
  return {
    format: declarationExportSurfaceFormat,
    modules,
    hazards: dedupeHazards(allHazards, (item) => item.detail)
  }
}
