/**
 * Static environment inputs of a JS or TS module. Only names are collected.
 * No source is evaluated and no value from the host enters the parser.
 *
 * @since 1.0.0
 * @private
 */

import * as ts from "typescript-7/unstable/ast"
import { parseModules } from "./ParseModule.ts"

/**
 * Whether to parse an input as JavaScript or TypeScript.
 *
 * @private
 * @since 1.0.0
 */
export const isSource = (path: string): boolean => /\.(?:[cm]?[jt]s|[jt]sx|vibe)$/i.test(path)

/**
 * Match complete names so GITHUB_REF_NAME does not depend on GITHUB_REF too.
 *
 * @private
 * @since 1.0.0
 */
export const commandNames = (text: string): ReadonlySet<string> => new Set(text.match(/[A-Za-z_][A-Za-z0-9_]*/g))

const env = Symbol("env")
const runtime = Symbol("runtime")
const either = Symbol("runtime or environment")
type Value = string | typeof env | typeof runtime | typeof either | undefined
const mayBeEnv = (value: Value) => value === env || value === either
const mayBeRuntime = (value: Value) => value === runtime || value === either

const mergeAliases = (left: Value, right: Value): Value => {
  if (typeof left !== "symbol") return typeof right === "symbol" ? right : undefined
  return typeof right === "symbol" && left !== right ? either : left
}

const assignsAlias = (node: ts.Node): node is ts.BinaryExpression =>
  ts.isBinaryExpression(node) && (
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
  )

const processModule = (node: ts.Node) =>
  ts.isStringLiteral(node) && (node.text === "node:process" || node.text === "process")

/** A lexical constant is useful for both an alias of the object and a computed key. */
const reads = (source: ts.SourceFile, add: (name: string) => void) => {
  type Scope = Map<string, Value>
  const moduleScope: Scope = new Map()
  const scopes: Array<Scope> = [new Map([["process", runtime], ["Bun", runtime]]), moduleScope]
  const varScopes = [moduleScope]
  const bindingScope = (name: string) => scopes.findLast((scope) => scope.has(name))
  const resolve = (node: ts.Node): Value => {
    if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
    if (ts.isIdentifier(node)) return bindingScope(node.text)?.get(node.text)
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
    if (assignsAlias(node)) {
      const value = resolve(node.right)
      return node.operatorToken.kind === ts.SyntaxKind.EqualsToken ? value : mergeAliases(resolve(node.left), value)
    }
    if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) return runtime
    if (
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "require" &&
      node.arguments.length === 1 && processModule(node.arguments[0]!)
    ) return runtime
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : resolve(node.argumentExpression)
      if (key === "env" && mayBeRuntime(resolve(node.expression))) return env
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
  // Assignments and var redeclarations may not execute. Within one scope
  // they can add an object identity but never discard a possible earlier
  // one. A declaration in another scope shadows the name independently.
  const bind = (name: string, value: Value, declaration?: Scope) => {
    if (declaration === undefined && typeof value !== "symbol") return
    // A var name belongs to the function, but its initializer writes the
    // nearest visible binding, which can be a same-named catch parameter.
    if (declaration !== undefined && !declaration.has(name)) declaration.set(name, undefined)
    const scope = bindingScope(name) ?? varScopes.at(-1)!
    const previous = scope.get(name)
    if (previous === undefined) scope.set(name, value)
    else if (typeof previous === "symbol") scope.set(name, mergeAliases(previous, value))
  }
  // Declarations use binding patterns. Assignments use object literals,
  // including a binary expression for a nested pattern with a default.
  const destructure = (
    pattern: ts.ObjectBindingPattern | ts.ObjectLiteralExpression,
    value: Value,
    declaration?: Scope
  ): void => {
    const entries = ts.isObjectBindingPattern(pattern) ? pattern.elements : pattern.properties
    for (const entry of entries) {
      if (ts.isSpreadAssignment(entry) || (ts.isBindingElement(entry) && entry.dotDotDotToken)) continue
      const property = ts.isBindingElement(entry) ? entry.propertyName ?? entry.name! : entry.name
      const key = ts.isComputedPropertyName(property)
        ? resolve(property.expression)
        : ts.isIdentifier(property)
        ? property.text
        : resolve(property)
      if (mayBeEnv(value)) use(key)
      const nested = mayBeRuntime(value) && key === "env" ? env : undefined
      const target = ts.isPropertyAssignment(entry) ? entry.initializer : entry.name!
      const binding = ts.isBinaryExpression(target) && target.operatorToken.kind === ts.SyntaxKind.EqualsToken
        ? target.left
        : target
      if (ts.isObjectBindingPattern(binding) || ts.isObjectLiteralExpression(binding)) {
        destructure(binding, nested, declaration)
      } else if (ts.isIdentifier(binding)) bind(binding.text, nested, declaration)
    }
  }
  const walk = (node: ts.Node): void => {
    if (ts.isTypeNode(node)) return
    const varScope = ts.isFunctionLikeDeclaration(node) || ts.isClassStaticBlockDeclaration(node) ||
      ts.isModuleBlock(node)
    const scoped = varScope || ts.isBlock(node) || ts.isCatchClause(node) || ts.isCaseBlock(node) ||
      ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
    if (scoped) scopes.push(new Map())
    if (varScope) varScopes.push(scopes.at(-1)!)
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
      // Parameters and catch bindings belong to their own lexical scope.
      const flags = ts.isVariableDeclarationList(node.parent) ? node.parent.flags : ts.NodeFlags.Let
      const declaration = (flags & ts.NodeFlags.BlockScoped) === 0 ? varScopes.at(-1)! : scopes.at(-1)!
      if (ts.isIdentifier(node.name)) {
        const constant = (flags & ts.NodeFlags.Const) !== 0
        bind(node.name.text, constant || typeof value === "symbol" ? value : undefined, declaration)
      } else if (ts.isObjectBindingPattern(node.name)) {
        destructure(node.name, value, declaration)
      }
    }
    if (assignsAlias(node)) {
      if (ts.isObjectLiteralExpression(node.left)) destructure(node.left, resolve(node.right))
      else if (ts.isIdentifier(node.left)) bind(node.left.text, resolve(node.right))
    }
    if (ts.isPropertyAccessExpression(node) && mayBeEnv(resolve(node.expression))) add(node.name.text)
    if (ts.isElementAccessExpression(node) && mayBeEnv(resolve(node.expression))) use(resolve(node.argumentExpression))
    if (
      ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InKeyword &&
      mayBeEnv(resolve(node.right))
    ) {
      use(resolve(node.left))
    }
    node.forEachChild(walk)
    if (varScope) varScopes.pop()
    if (scoped) scopes.pop()
  }
  walk(source)
}

/**
 * Maximum source bytes in one batch for the native parser.
 *
 * @private
 * @since 1.0.0
 */
export const sourceLimit = 8 * 1024 * 1024

/**
 * Collect the supplied names read by a group of modules. Keep all names if
 * the compiler fails or a source exceeds the batch limit.
 *
 * @private
 * @since 1.0.0
 */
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
