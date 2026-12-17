/**
 * Static environment inputs of a JS or TS module. Only names are collected.
 * No source is evaluated and no value from the host enters the parser.
 *
 * @since 1.0.0
 * @private
 */
import * as ts from "typescript-7/unstable/ast"
import { parseModules } from "./ParseModule.ts"

/** @internal */
export const isSource = (path: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx|vibe)$/i.test(path)

/** Match complete names so GITHUB_REF_NAME does not depend on GITHUB_REF too.
 * @internal */
export const commandNames = (text: string): ReadonlySet<string> => new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g))

const env = Symbol("env")
const runtime = Symbol("runtime")
type Value = string | typeof env | typeof runtime | undefined

const processModule = (node: ts.Node) =>
  ts.isStringLiteral(node) && (node.text === "node:process" || node.text === "process")

/** A lexical constant is useful for both an alias of the object and a computed key. */
const reads = (source: ts.SourceFile, add: (name: string) => void) => {
  const scopes: Array<Map<string, Value>> = [new Map([["process", runtime], ["Bun", runtime]])]
  const resolve = (node: ts.Node): Value => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) {
      for (let i = scopes.length - 1; i >= 0; i--) {
        if (scopes[i]!.has(node.text)) return scopes[i]!.get(node.text)
      }
    }
    if (
      ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertion(node) ||
      ts.isNonNullExpression(node) || ts.isSatisfiesExpression(node)
    ) return resolve(node.expression)
    if (ts.isTemplateExpression(node)) {
      let key = node.head.text
      for (const span of node.templateSpans) {
        const part = resolve(span.expression)
        if (typeof part !== "string" || key.length + part.length > 4096) return undefined
        key += part + span.literal.text
      }
      return key
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
      const a = resolve(node.left)
      const b = resolve(node.right)
      // Bound constant folding, including repeated doubling in generated code.
      if (typeof a === "string" && typeof b === "string" && a.length + b.length <= 4096) return a + b
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) return runtime
    if (
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" &&
      node.arguments.length === 1 && processModule(node.arguments[0]!)
    ) return runtime
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : resolve(node.argumentExpression)
      if (key === "env" && resolve(node.expression) === runtime) return env
      if (
        (key === "process" || key === "Bun") && ts.isIdentifier(node.expression) &&
        node.expression.text === "globalThis"
      ) {
        return runtime
      }
    }
    return undefined
  }
  const use = (value: Value) => {
    if (typeof value === "string") add(value)
  }
  const walk = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return
    const scoped = ts.isBlock(node) || ts.isFunctionLikeDeclaration(node)
    if (scoped) scopes.push(new Map())
    if (ts.isImportDeclaration(node) && processModule(node.moduleSpecifier)) {
      const clause = node.importClause
      if (clause?.name !== undefined) scopes.at(-1)!.set(clause.name.text, runtime)
      const bindings = clause?.namedBindings
      if (bindings !== undefined) {
        if (ts.isNamespaceImport(bindings)) scopes.at(-1)!.set(bindings.name.text, runtime)
        else {
          for (const item of bindings.elements) {
            if ((item.propertyName ?? item.name).text === "env") scopes.at(-1)!.set(item.name.text, env)
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) || ts.isParameterDeclaration(node)) {
      const value = node.initializer === undefined ? undefined : resolve(node.initializer)
      if (ts.isIdentifier(node.name)) {
        const constant = ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const) !== 0
        scopes.at(-1)!.set(node.name.text, constant ? value : undefined)
      } else if (ts.isObjectBindingPattern(node.name)) {
        for (const entry of node.name.elements) {
          const property = entry.propertyName ?? entry.name
          if (property === undefined || entry.dotDotDotToken !== undefined) continue
          const key = ts.isComputedPropertyName(property)
            ? resolve(property.expression)
            : ts.isIdentifier(property)
            ? property.text
            : resolve(property)
          if (value === env) use(key)
          if (entry.name !== undefined && ts.isIdentifier(entry.name)) {
            scopes.at(-1)!.set(entry.name.text, value === runtime && key === "env" ? env : undefined)
          }
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && resolve(node.expression) === env) add(node.name.text)
    if (ts.isElementAccessExpression(node) && resolve(node.expression) === env) use(resolve(node.argumentExpression))
    if (
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword && resolve(node.right) === env
    ) {
      use(resolve(node.left))
    }
    node.forEachChild(walk)
    if (scoped) scopes.pop()
  }
  walk(source)
}

// Bound the memory held by the native parser and its IPC buffers. An oversized
// source or a broken compiler must not give a reusable result at another value.
/** @internal */
export const sourceLimit = 8 * 1024 * 1024

/** @internal */
export const collect = (names: ReadonlyArray<string>, parse = parseModules) => {
  const candidates = new Set(names)
  const found = new Set<string>()
  const pending: Array<{ readonly path: string; readonly text: string }> = []
  let size = 0
  const uncertain = () => {
    for (const name of candidates) found.add(name)
  }
  const flush = () => {
    if (pending.length === 0) return
    try {
      for (const tree of parse(pending)) {
        reads(tree, (name) => {
          if (candidates.has(name)) found.add(name)
        })
      }
    } catch {
      uncertain()
    }
    pending.length = 0
    size = 0
  }
  const source = (path: string, bytes: Buffer) => {
    if (found.size === candidates.size || /\.d\.(?:[cm]?ts|vibe)$/i.test(path)) return
    if (!bytes.includes("env") && !bytes.includes("\\u") && !bytes.includes("\\x")) return
    if (bytes.length > sourceLimit) return uncertain()
    if (size + bytes.length > sourceLimit || pending.length >= 128) flush()
    size += bytes.length
    pending.push({ path, text: bytes.toString("utf8") })
  }
  const finish = () => {
    flush()
    return found
  }
  return { source, uncertain, finish }
}
