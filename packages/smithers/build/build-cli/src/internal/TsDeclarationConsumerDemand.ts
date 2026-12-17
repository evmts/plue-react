/**
 * TypeScript 7 syntax-only extraction of consumer package import demands and
 * broad-usage soundness hazards for shadow-only declaration evaluation.
 *
 * Parses consumer TypeScript/JavaScript modules through {@link parseModules}
 * (no real filesystem access), collects named imports per package subpath, and
 * records every broad import pattern that defeats naive named-export filtering
 * (namespace imports, side-effect imports, re-exports, `import = require`,
 * dynamic imports, `require`, `import("...")` type queries, JSDoc `@import`,
 * module augmentations, and triple-slash directives).
 *
 * @since 1.0.0
 * @private
 */

import * as ts from "typescript-7/unstable/ast"
import { parseModules } from "./ParseModule.ts"
import { byCodeUnit } from "./Text.ts"
import { dedupeHazards, literalStringOf } from "./TsDeclarationExports.ts"
import { normalizeWorkspaceRel } from "./TsDeclarationManifest.ts"

/**
 * Consumer import patterns that cannot be narrowed safely by named-export
 * filtering.
 *
 * @category models
 * @since 1.0.0
 */
export type ConsumerImportHazardKind =
  | "consumer-namespace-import"
  | "consumer-side-effect-import"
  | "consumer-reexport"
  | "consumer-import-equals"
  | "consumer-dynamic-import"
  | "consumer-require"
  | "consumer-import-type"
  | "consumer-jsdoc-import"
  | "consumer-module-augmentation"
  | "consumer-triple-slash-reference"

/**
 * One broad or non-narrowable consumer import pattern.
 *
 * @category models
 * @since 1.0.0
 */
export interface ConsumerImportHazard {
  readonly kind: ConsumerImportHazardKind
  readonly file: string
  readonly specifier: string
}

/**
 * Consumer package import demand extracted from TypeScript/JavaScript sources.
 *
 * @category models
 * @since 1.0.0
 */
export interface ConsumerImportDemand {
  readonly packageName: string
  readonly importsBySubpath: Readonly<Record<string, ReadonlyArray<string>>>
  readonly hazards: ReadonlyArray<ConsumerImportHazard>
}

const packageSubpathOf = (specifier: string, packageName: string): string | undefined => {
  if (specifier === packageName) return "."
  if (specifier.startsWith(`${packageName}/`)) return `./${specifier.slice(packageName.length + 1)}`
  return undefined
}

/**
 * Extracts every named import and every broad/unsafe usage pattern targeting
 * `packageName` across a consumer's source files.
 *
 * @category declarations
 * @since 1.0.0
 */
export const extractConsumerImportDemand = (
  files: ReadonlyArray<{ readonly path: string; readonly text: string }>,
  packageName: string
): ConsumerImportDemand => {
  const normalized = files
    .map((file) => ({ path: normalizeWorkspaceRel(file.path), text: file.text }))
    .sort((left, right) => byCodeUnit(left.path, right.path))
  if (normalized.length === 0) return { packageName, importsBySubpath: {}, hazards: [] }
  const sources = parseModules(normalized)
  const namesBySubpath = new Map<string, Set<string>>()
  const hazards: Array<ConsumerImportHazard> = []

  const addImportName = (subpath: string, name: string): void => {
    let set = namesBySubpath.get(subpath)
    if (set === undefined) {
      set = new Set<string>()
      namesBySubpath.set(subpath, set)
    }
    set.add(name)
  }

  for (let index = 0; index < normalized.length; index += 1) {
    const filePath = normalized[index]!.path
    const source = sources[index]!
    for (const ref of source.referencedFiles) {
      hazards.push({ kind: "consumer-triple-slash-reference", file: filePath, specifier: ref.fileName })
    }
    for (const ref of source.typeReferenceDirectives) {
      if (packageSubpathOf(ref.fileName, packageName) !== undefined) {
        hazards.push({ kind: "consumer-triple-slash-reference", file: filePath, specifier: ref.fileName })
      }
    }

    const visited = new Set<ts.Node>()
    const walk = (node: ts.Node): void => {
      if (visited.has(node)) return
      visited.add(node)

      const isJsImport = node.kind === ts.SyntaxKind.JSImportDeclaration
      if (ts.isImportDeclaration(node)) {
        const spec = literalStringOf(node.moduleSpecifier)
        const subpath = spec === undefined ? undefined : packageSubpathOf(spec, packageName)
        if (subpath !== undefined) {
          if (isJsImport) {
            hazards.push({ kind: "consumer-jsdoc-import", file: filePath, specifier: spec! })
            return
          }
          const clause = node.importClause
          if (clause === undefined) {
            hazards.push({ kind: "consumer-side-effect-import", file: filePath, specifier: spec! })
          } else {
            if (clause.name !== undefined) addImportName(subpath, "default")
            if (clause.namedBindings !== undefined) {
              if (ts.isNamedImports(clause.namedBindings)) {
                for (const element of clause.namedBindings.elements) {
                  const imported = element.propertyName === undefined ? element.name.text : element.propertyName.text
                  addImportName(subpath, imported)
                }
              } else {
                hazards.push({ kind: "consumer-namespace-import", file: filePath, specifier: spec! })
              }
            }
          }
        }
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
        const spec = literalStringOf(node.moduleSpecifier)
        if (spec !== undefined && packageSubpathOf(spec, packageName) !== undefined) {
          hazards.push({ kind: "consumer-reexport", file: filePath, specifier: spec })
        }
      } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
        const spec = literalStringOf(node.moduleReference.expression)
        if (spec !== undefined && packageSubpathOf(spec, packageName) !== undefined) {
          hazards.push({ kind: "consumer-import-equals", file: filePath, specifier: spec })
        }
      } else if (ts.isImportTypeNode(node)) {
        const spec = ts.isLiteralTypeNode(node.argument) ? literalStringOf(node.argument.literal) : undefined
        if (spec === undefined) {
          hazards.push({ kind: "consumer-import-type", file: filePath, specifier: node.argument.getText(source) })
        } else if (packageSubpathOf(spec, packageName) !== undefined) {
          hazards.push({ kind: "consumer-import-type", file: filePath, specifier: spec })
        }
      } else if (ts.isJSDocImportTag(node)) {
        const spec = literalStringOf(node.moduleSpecifier)
        if (spec !== undefined && packageSubpathOf(spec, packageName) !== undefined) {
          hazards.push({ kind: "consumer-jsdoc-import", file: filePath, specifier: spec })
        }
      } else if (ts.isModuleDeclaration(node) && ts.isStringLiteral(node.name)) {
        if (packageSubpathOf(node.name.text, packageName) !== undefined) {
          hazards.push({ kind: "consumer-module-augmentation", file: filePath, specifier: node.name.text })
        }
      } else if (ts.isCallExpression(node)) {
        const callee = node.expression
        const arg = node.arguments[0]
        if (callee.kind === ts.SyntaxKind.ImportKeyword) {
          const spec = arg === undefined ? undefined : literalStringOf(arg)
          if (spec === undefined || packageSubpathOf(spec, packageName) !== undefined) {
            hazards.push({
              kind: "consumer-dynamic-import",
              file: filePath,
              specifier: spec ?? (arg === undefined ? "import()" : arg.getText(source))
            })
          }
        } else if (ts.isIdentifier(callee) && callee.text === "require") {
          const spec = arg === undefined ? undefined : literalStringOf(arg)
          if (spec === undefined || packageSubpathOf(spec, packageName) !== undefined) {
            hazards.push({
              kind: "consumer-require",
              file: filePath,
              specifier: spec ?? (arg === undefined ? "require()" : arg.getText(source))
            })
          }
        }
      }

      node.forEachChild(walk)
      if (ts.isStatement(node) || ts.isVariableDeclaration(node) || ts.isPropertySignatureDeclaration(node)) {
        for (const tag of ts.getJSDocTags(node)) walk(tag)
      }
    }
    walk(source)
  }

  const importsBySubpath: Record<string, ReadonlyArray<string>> = {}
  for (const subpath of [...namesBySubpath.keys()].sort(byCodeUnit)) {
    importsBySubpath[subpath] = [...namesBySubpath.get(subpath)!].sort(byCodeUnit)
  }
  return {
    packageName,
    importsBySubpath,
    hazards: dedupeHazards(hazards, (item) => item.specifier)
  }
}
