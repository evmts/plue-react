/**
 * Name resolution for one bundled ES module.
 *
 * Every identifier read resolves to a binding the bundle declares, or to
 * nothing, which makes it a global the host has to supply. One walk, no type
 * checker: a checker answers the same question for the 3 MB bundles this reads,
 * but takes seconds to build its program.
 */
import ts from "typescript"

const K = ts.SyntaxKind

/** One declared name: where it is declared, and every value the bundle gives it. */
class Binding {
  constructor(name, scope, kind) {
    this.name = name
    this.scope = scope
    this.kind = kind
    /** Declarations and assigned expressions, the code a read of the name can reach. */
    this.values = []
    /** Property names assigned or defined on it with one static key, mapped to their values. */
    this.members = new Map()
    /** The single initializer of a name nothing else assigns; `undefined` when it has several values. */
    this.init = undefined
    this.writes = 0
  }
}

class Scope {
  constructor(parent, isFunction) {
    this.parent = parent
    this.isFunction = isFunction
    this.names = new Map()
  }
  declare(name, kind) {
    let binding = this.names.get(name)
    if (binding === undefined) this.names.set(name, binding = new Binding(name, this, kind))
    return binding
  }
  lookup(name) {
    for (let scope = this; scope !== undefined; scope = scope.parent) {
      const binding = scope.names.get(name)
      if (binding !== undefined) return binding
    }
    return undefined
  }
  get functionScope() {
    let scope = this
    while (!scope.isFunction) scope = scope.parent
    return scope
  }
}

/** Whether an identifier is a property name, a label or a declared name rather than a read. */
const isName = (node) => {
  const parent = node.parent
  switch (parent.kind) {
    case K.PropertyAccessExpression:
      return parent.name === node
    case K.PropertyAssignment:
    case K.MethodDeclaration:
    case K.PropertyDeclaration:
    case K.GetAccessor:
    case K.SetAccessor:
    case K.FunctionDeclaration:
    case K.FunctionExpression:
    case K.ClassDeclaration:
    case K.ClassExpression:
    case K.VariableDeclaration:
    case K.Parameter:
      return parent.name === node
    case K.BindingElement:
      return parent.name === node || parent.propertyName === node
    case K.LabeledStatement:
    case K.BreakStatement:
    case K.ContinueStatement:
      return parent.label === node
    case K.ImportSpecifier:
    case K.ImportClause:
    case K.NamespaceImport:
    case K.MetaProperty:
      return true
    case K.ExportSpecifier:
      return parent.propertyName !== undefined && parent.name === node
    default:
      return false
  }
}

export const isFunction = (node) => ts.isFunctionLike(node) || node.kind === K.ClassStaticBlockDeclaration

/**
 * Parses `code` and resolves it. `resolve(identifier)` is the binding an
 * identifier reads, or `undefined` for a global; `declared(node)` is the
 * binding a declaration node makes.
 */
export const analyze = (code) => {
  const source = ts.createSourceFile("bundle.js", code, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS)
  const top = new Scope(undefined, true)
  const scopes = new Map([[source, top]])
  const declared = new Map()

  const declareName = (name, scope, kind, value) => {
    if (ts.isIdentifier(name)) {
      const binding = scope.declare(name.text, kind)
      declared.set(name, binding)
      if (value !== undefined) binding.values.push(value)
      return binding
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) declareName(element.name, scope, kind, element)
    }
    return undefined
  }

  // First pass: every declaration, so a read above its declaration resolves.
  const collect = (node, scope) => {
    let inner = scope
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      const binding = scope.declare(node.name.text, "function")
      binding.values.push(node)
      binding.init = node
      binding.writes++
      declared.set(node.name, binding)
    } else if (ts.isClassDeclaration(node) && node.name !== undefined) {
      const binding = scope.declare(node.name.text, "class")
      binding.values.push(node)
      binding.init = node
      binding.writes++
      declared.set(node.name, binding)
    }
    if (isFunction(node)) {
      inner = new Scope(scope, true)
      if (ts.isFunctionExpression(node) && node.name !== undefined) {
        const binding = inner.declare(node.name.text, "function")
        binding.init = node
        binding.writes++
        declared.set(node.name, binding)
      }
      for (const parameter of node.parameters ?? []) declareName(parameter.name, inner, "parameter", undefined)
      scopes.set(node, inner)
    } else if (ts.isClassExpression(node) && node.name !== undefined) {
      inner = new Scope(scope, false)
      declared.set(node.name, inner.declare(node.name.text, "class"))
      scopes.set(node, inner)
    } else if (
      ts.isBlock(node) && !isFunction(node.parent) || ts.isForStatement(node) || ts.isForInStatement(node) ||
      ts.isForOfStatement(node) || ts.isCaseBlock(node) || ts.isCatchClause(node)
    ) {
      inner = new Scope(scope, false)
      scopes.set(node, inner)
    } else if (ts.isVariableDeclaration(node) && !ts.isCatchClause(node.parent)) {
      const isVar = (node.parent.flags & ts.NodeFlags.BlockScoped) === 0
      const binding = declareName(node.name, isVar ? scope.functionScope : scope, "variable", node.initializer)
      if (binding !== undefined && node.initializer !== undefined) {
        binding.writes++
        binding.init = node.initializer
      }
      if (!ts.isIdentifier(node.name)) declared.set(node, node.name)
    } else if (ts.isVariableDeclaration(node)) {
      declareName(node.name, scope, "parameter", undefined)
    } else if (ts.isImportClause(node) && node.name !== undefined) {
      scope.declare(node.name.text, "import").values.push(node.parent)
    } else if (ts.isNamespaceImport(node) || ts.isImportSpecifier(node)) {
      let declaration = node
      while (!ts.isImportDeclaration(declaration)) declaration = declaration.parent
      scope.declare(node.name.text, "import").values.push(declaration)
    }
    ts.forEachChild(node, (child) => collect(child, inner))
  }
  ts.forEachChild(source, (child) => collect(child, top))

  const scopeOf = (node) => {
    for (let current = node; current !== undefined; current = current.parent) {
      const scope = scopes.get(current)
      // A function's own name and heritage belong outside it; neither is read through here.
      if (scope !== undefined) return scope
    }
    return top
  }
  const cache = new Map()
  const resolve = (identifier) => {
    if (cache.has(identifier)) return cache.get(identifier)
    const binding = declared.get(identifier) ?? scopeOf(identifier).lookup(identifier.text)
    cache.set(identifier, binding)
    return binding
  }

  // Second pass: assignments, so a name's values are all of them.
  const assign = (node) => {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= K.FirstAssignment && node.operatorToken.kind <= K.LastAssignment) {
      let target = node.left
      while (ts.isParenthesizedExpression(target)) target = target.expression
      if (ts.isIdentifier(target)) {
        const binding = resolve(target)
        if (binding !== undefined) {
          binding.values.push(node.right)
          binding.writes++
          binding.init = binding.writes === 1 ? node.right : undefined
        }
      } else {
        let base = target
        while (ts.isPropertyAccessExpression(base) || ts.isElementAccessExpression(base)) base = base.expression
        if (ts.isIdentifier(base)) {
          const binding = resolve(base)
          if (binding !== undefined && binding.kind !== "parameter") binding.values.push(node.right)
        } else if (ts.isArrayLiteralExpression(target) || ts.isObjectLiteralExpression(target)) {
          const mark = (child) => {
            if (ts.isIdentifier(child) && !isName(child)) {
              const binding = resolve(child)
              if (binding !== undefined) {
                binding.writes += 2
                binding.init = undefined
                binding.values.push(node.right)
              }
            }
            ts.forEachChild(child, mark)
          }
          mark(target)
        }
      }
    } else if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) && ts.isIdentifier(node.operand) &&
      (node.operator === K.PlusPlusToken || node.operator === K.MinusMinusToken)) {
      const binding = resolve(node.operand)
      if (binding !== undefined) {
        binding.writes += 2
        binding.init = undefined
      }
    } else if (
      // esbuild's `__export(ns, { name: () => value })`: a namespace object with static members.
      ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "__export" &&
      node.arguments.length === 2 && ts.isIdentifier(node.arguments[0]) &&
      ts.isObjectLiteralExpression(node.arguments[1])
    ) {
      const binding = resolve(node.arguments[0])
      if (binding !== undefined) {
        binding.namespace = true
        for (const property of node.arguments[1].properties) {
          if (ts.isPropertyAssignment(property) && ts.isArrowFunction(property.initializer)) {
            binding.members.set(property.name.text, property.initializer.body)
          }
        }
      }
    }
    ts.forEachChild(node, assign)
  }
  assign(source)
  return { source, top, resolve, declared, isName, scopeOf }
}
