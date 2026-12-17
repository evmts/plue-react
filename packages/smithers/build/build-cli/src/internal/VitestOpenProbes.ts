/**
 * AST detection of open runtime filesystem/path probes that static import and
 * `new URL("literal", import.meta.url)` closure analysis cannot bound.
 *
 * @since 1.0.0
 */

import * as ts from "typescript-7/unstable/ast"
import { parseModules } from "./ParseModule.ts"

const sourceProbePattern = /\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs|vibe)$/i
const declarationPattern = /\.d\.(?:vibe\.)?(?:ts|mts|cts)$/i
const openProbeHint =
  /\b(?:setupFiles|globalSetup)\b|import\s*\.\s*meta|\b__dirname\b|\b__filename\b|process\s*\.\s*cwd\b/

const isImportMeta = (node: ts.Node): boolean =>
  ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword && node.name.text === "meta"

const isImportMetaUrl = (node: ts.Expression): boolean =>
  ts.isPropertyAccessExpression(node) && node.name.text === "url" && isImportMeta(node.expression)

const isStaticStringLiteral = (node: ts.Expression): boolean =>
  ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)

const isNonEvaluatedIdentifierSlot = (node: ts.Identifier, parent: ts.Node): boolean =>
  (ts.isImportSpecifier(parent) && parent.propertyName === node) ||
  (ts.isPropertyAccessExpression(parent) ||
      ts.isMethodDeclaration(parent) ||
      ts.isParameterDeclaration(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isPropertySignatureDeclaration(parent) ||
      ts.isVariableDeclaration(parent)) &&
    parent.name === node

/**
 * Reports whether a parsed module contains an open runtime filesystem/path
 * probe that static import and `new URL("literal", import.meta.url)` analysis
 * cannot bound (`import.meta.dirname`, `import.meta.filename`, unclosed
 * `import.meta.url`, bare or computed `import.meta` access, `__dirname`,
 * `__filename`, or `process.cwd()`).
 *
 * @category analysis
 * @since 1.0.0
 */
export const hasOpenRuntimePathProbe = (
  source: ts.SourceFile,
  sharedSetup: (path: string) => boolean = () => false
): boolean => {
  const closedImportMetaUrls = new Set<ts.Node>()
  let found = false
  const walk = (node: ts.Node, parent: ts.Node | undefined): void => {
    if (found) return
    // A hook named by a string can run before every file without an import
    // edge. Accept only explicit shared files or URL references traced below.
    if (
      ts.isPropertyAssignment(node) && (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) &&
      (node.name.text === "setupFiles" || node.name.text === "globalSetup")
    ) {
      const entries = ts.isArrayLiteralExpression(node.initializer) ? node.initializer.elements : [node.initializer]
      for (const entry of entries) {
        if (ts.isStringLiteral(entry) && sharedSetup(entry.text)) continue
        if (
          ts.isPropertyAccessExpression(entry) && entry.name.text === "pathname" &&
          ts.isNewExpression(entry.expression) && ts.isIdentifier(entry.expression.expression) &&
          entry.expression.expression.text === "URL" && entry.expression.arguments?.length === 2 &&
          isStaticStringLiteral(entry.expression.arguments[0]!) && isImportMetaUrl(entry.expression.arguments[1]!)
        ) continue
        found = true
        return
      }
    }
    if (
      ts.isNewExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "URL" &&
      node.arguments !== undefined &&
      node.arguments.length === 2
    ) {
      const first = node.arguments[0]!
      const second = node.arguments[1]!
      if (isStaticStringLiteral(first) && isImportMetaUrl(second)) {
        closedImportMetaUrls.add(second)
      }
    }
    if (ts.isPropertyAccessExpression(node) && isImportMeta(node.expression)) {
      if (node.name.text !== "url" && node.name.text !== "env") {
        found = true
        return
      }
      if (node.name.text === "url" && !closedImportMetaUrls.has(node)) {
        found = true
        return
      }
    }
    if (
      isImportMeta(node) &&
      !(parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.expression === node)
    ) {
      found = true
      return
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "cwd"
    ) {
      found = true
      return
    }
    if (
      parent !== undefined &&
      ts.isIdentifier(node) &&
      (node.text === "__dirname" || node.text === "__filename") &&
      !isNonEvaluatedIdentifierSlot(node, parent)
    ) {
      found = true
      return
    }
    node.forEachChild((child) => {
      walk(child, node)
    })
  }
  walk(source, undefined)
  return found
}

/**
 * Classifies workspace source files for open runtime path probes. Unreadable or
 * unparseable source files fail closed by joining the returned open-probe set.
 *
 * @category analysis
 * @since 1.0.0
 */
export const classifyOpenProbeFiles = async (
  paths: Iterable<string>,
  options: {
    readonly readText: (path: string) => Promise<string>
    readonly sharedSetup?: ((path: string) => boolean) | undefined
    readonly parse?: (
      inputs: ReadonlyArray<{ readonly path: string; readonly text: string }>
    ) => ReadonlyArray<ts.SourceFile>
  }
): Promise<ReadonlySet<string>> => {
  const openFiles = new Set<string>()
  const pending: Array<{ readonly path: string; readonly text: string }> = []
  for (const path of paths) {
    if (!sourceProbePattern.test(path) || declarationPattern.test(path)) continue
    let text: string
    try {
      text = await options.readText(path)
    } catch {
      openFiles.add(path)
      continue
    }
    // Access through fs (including aliased imports), subprocesses and Bun
    // can depend on the presence of files not named by a static import.
    // Keep the entire declaration for these units, including negative reads.
    if (
      /["'\x60](?:node:)?(?:fs(?:\/promises)?|child_process|module|worker_threads|fs-extra|glob|fast-glob)["'\x60]|\b(?:Bun|Deno|existsSync|readFileSync|readdirSync|statSync)\b/
        .test(text)
    ) {
      openFiles.add(path)
    } else if (openProbeHint.test(text)) pending.push({ path, text })
  }
  if (pending.length > 0) {
    const parse = options.parse ?? parseModules
    try {
      const trees = parse(pending)
      for (let index = 0; index < pending.length; index += 1) {
        if (hasOpenRuntimePathProbe(trees[index]!, options.sharedSetup)) openFiles.add(pending[index]!.path)
      }
    } catch {
      for (const item of pending) openFiles.add(item.path)
    }
  }
  return openFiles
}
