/**
 * What each export of a bundle asks of its host, specialised to one host.
 *
 * The bundle is a graph: a top-level name is a node, and a read of one name in
 * another's code is an edge. A node's code is walked once per host, with every
 * condition the host decides already decided: where `process` does not exist,
 * `typeof process === "undefined" ? fallback() : process.pid` is `fallback()`.
 * What is left and still needs something the host lacks is a break, and the
 * path of names from the export to it is the explanation.
 *
 * The answer for an export is one of:
 * - `breaks`: some code it reaches needs what the host lacks. Reachable is not
 *   the same as taken: it is a "may".
 * - `unknown`: nothing breaks, but some reached code names the host in a way
 *   the walk cannot read (`import(name)`, `globalThis[name]`).
 * - `runs`: neither.
 *
 * Code at module scope is not this module's question. The host answers it by
 * loading the bundle (`host.mjs`).
 */
import ts from "typescript"
import { analyze, isFunction } from "./scope.mjs"

const K = ts.SyntaxKind
const UNDEFINED = Object.freeze({ v: undefined, host: true })
const globalObjects = new Set(["globalThis", "self", "window", "global"])
const maxPath = 4

const strip = (node) => {
  while (
    ts.isParenthesizedExpression(node) ||
    ts.isBinaryExpression(node) && node.operatorToken.kind === K.CommaToken && ts.isNumericLiteral(node.left)
  ) node = ts.isParenthesizedExpression(node) ? node.expression : node.right
  return node
}

const isTruthy = (value) => value.path !== undefined ? true : Boolean(value.v)

/** Whether control cannot leave `statement` downward. */
const terminates = (statement) => {
  if (ts.isReturnStatement(statement) || ts.isThrowStatement(statement)) return true
  if (ts.isBlock(statement)) return statement.statements.some(terminates)
  if (ts.isIfStatement(statement)) {
    return statement.elseStatement !== undefined && terminates(statement.thenStatement) &&
      terminates(statement.elseStatement)
  }
  return false
}

export class Program {
  constructor(code) {
    this.code = code
    Object.assign(this, analyze(code))
    this.loadEvaluated = this.#modulesEvaluatedAtLoad()
  }

  /** `export { a as b }` of the bundle: export name to the binding it names. */
  exports() {
    const found = new Map()
    for (const statement of this.source.statements) {
      if (!ts.isExportDeclaration(statement) || statement.exportClause === undefined) continue
      for (const element of statement.exportClause.elements ?? []) {
        const binding = this.top.lookup((element.propertyName ?? element.name).text)
        if (binding !== undefined) found.set(element.name.text, { binding })
      }
    }
    return found
  }

  /**
   * Every callable place a consumer can name, `Sandbox.layer` for a namespace
   * export: the exports, opened `depth` levels through namespaces.
   */
  surface(depth = 2) {
    const found = new Map()
    const open = (name, node, level) => {
      if (node.binding.namespace && level > 0) {
        for (const [member, value] of node.binding.members) {
          const target = ts.isIdentifier(value) ? this.resolve(value) : undefined
          if (target !== undefined) open(`${name}.${member}`, { binding: target }, level - 1)
          else found.set(`${name}.${member}`, { binding: node.binding, member })
        }
      } else found.set(name, node)
    }
    for (const [name, node] of this.exports()) open(name, node, depth)
    return found
  }

  /** `require_x` and `init_x` wrappers whose module ran while the bundle loaded, which the host has judged. */
  #modulesEvaluatedAtLoad() {
    const found = new Set()
    const visit = (node) => {
      if (isFunction(node)) return
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
        const binding = this.resolve(node.expression)
        const body = this.moduleBody(binding)
        if (body !== undefined && !found.has(binding)) {
          found.add(binding)
          ts.forEachChild(body, visit)
        }
      }
      ts.forEachChild(node, visit)
    }
    ts.forEachChild(this.source, visit)
    return found
  }

  #wrapped(binding, wrapper) {
    const init = binding?.init
    if (init === undefined || !ts.isCallExpression(init) || !ts.isIdentifier(init.expression)) return undefined
    if (init.expression.text !== wrapper || !ts.isObjectLiteralExpression(init.arguments[0])) return undefined
    return init.arguments[0].properties[0]?.body
  }
  /** Whether `node` throws in its own function, itself or through a helper that does. */
  throws(node, depth = 0) {
    if (ts.isThrowStatement(node)) return true
    if (isFunction(node)) return false
    if (depth < 3 && ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const init = this.resolve(node.expression)?.init
      if (init !== undefined && isFunction(init) && init.body !== undefined && this.throws(init.body, depth + 1)) return true
    }
    return ts.forEachChild(node, (child) => this.throws(child, depth) || undefined) === true
  }
  isCommonJs(binding) {
    return this.#wrapped(binding, "__commonJS") !== undefined
  }
  /** The module esbuild deferred into a wrapper: CommonJS, or ES reached by `import()`. */
  moduleBody(binding) {
    return this.#wrapped(binding, "__commonJS") ?? this.#wrapped(binding, "__esm")
  }
}

/** One program against one host. `host.typeof(path)` answers from measurements; see `host.mjs`. */
export class Specialised {
  constructor(program, host) {
    this.program = program
    this.host = host
    this.summaries = new Map()
    this.evaluating = new Set()
    this.ownGlobals = new Set()
    this.ownGlobals = this.#ownGlobals()
  }

  /** The value of `node` where the host or a literal decides it, else `undefined`. */
  evaluate(node, depth = 0) {
    if (depth > 24) return undefined
    node = strip(node)
    const next = (child) => this.evaluate(child, depth + 1)
    switch (node.kind) {
      case K.StringLiteral:
      case K.NoSubstitutionTemplateLiteral:
        return { v: node.text }
      case K.NumericLiteral:
        return { v: Number(node.text) }
      case K.TrueKeyword:
        return { v: true }
      case K.FalseKeyword:
        return { v: false }
      case K.NullKeyword:
        return { v: null }
      case K.VoidExpression:
        return { v: undefined }
      case K.AwaitExpression:
        return next(node.expression)
      case K.Identifier:
        return this.#identifier(node, depth)
      case K.TypeOfExpression: {
        const operand = strip(node.expression)
        const value = next(operand)
        if (value === undefined) return undefined
        return { v: value.path === undefined ? typeof value.v : this.#type(value.path), host: value.host }
      }
      case K.PrefixUnaryExpression: {
        if (node.operator !== K.ExclamationToken) return undefined
        const value = next(node.operand)
        return value === undefined ? undefined : { v: !isTruthy(value), host: value.host }
      }
      case K.ConditionalExpression: {
        const condition = next(node.condition)
        return condition === undefined ? undefined : next(isTruthy(condition) ? node.whenTrue : node.whenFalse)
      }
      case K.PropertyAccessExpression:
      case K.ElementAccessExpression: {
        const base = next(node.expression)
        if (base === undefined) return undefined
        if (base.path === undefined) {
          if (base.v !== undefined && base.v !== null) return undefined
          if (node.questionDotToken !== undefined || base.short && ts.isOptionalChain(node)) {
            return { v: undefined, host: base.host, short: true }
          }
          return undefined
        }
        const key = this.#key(node, depth)
        return key === undefined ? undefined : this.#member(base.path, key)
      }
      case K.CallExpression:
        return this.#call(node, depth)
      case K.BinaryExpression:
        return this.#binary(node, next)
      default:
        return undefined
    }
  }

  /** A member read's key, where it is written or is a constant. */
  #key(node, depth) {
    if (ts.isPropertyAccessExpression(node)) return node.name.text
    const value = this.evaluate(node.argumentExpression, depth + 1)
    return typeof value?.v === "string" || typeof value?.v === "number" ? String(value.v) : undefined
  }

  /** Names the bundle itself puts on the global object, which the host cannot answer for. */
  #ownGlobals() {
    const names = new Set()
    const visit = (node) => {
      if (
        ts.isBinaryExpression(node) && node.operatorToken.kind >= K.FirstAssignment &&
        node.operatorToken.kind <= K.LastAssignment &&
        (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
      ) {
        const base = strip(node.left.expression)
        if (ts.isIdentifier(base) && this.evaluate(base)?.path?.length === 0) {
          const key = this.#key(node.left, 0)
          if (key !== undefined) names.add(key)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(this.program.source)
    return names
  }

  #type(path) {
    return path.length === 0 ? "object" : this.host.typeof(path)
  }

  #member(path, key) {
    if (path.length === 0 && this.ownGlobals.has(key)) return undefined
    if (path.length === 0 && globalObjects.has(key) && this.#type([key]) === "object") return { path: [], host: true }
    if (path.length >= maxPath) return undefined
    const type = this.#type([...path, key])
    if (type === undefined) return undefined
    if (type === "undefined") return UNDEFINED
    return type === "object" || type === "function" ? { path: [...path, key], host: true } : undefined
  }

  #identifier(node, depth) {
    if (node.text === "undefined") return { v: undefined }
    const binding = this.program.resolve(node)
    if (binding === undefined) return this.#member([], node.text)
    if (this.evaluating.has(binding)) return undefined
    this.evaluating.add(binding)
    try {
      if (binding.init !== undefined && binding.writes === 1 && !isFunction(binding.init) && !ts.isClassLike(binding.init)) {
        return this.evaluate(binding.init, depth + 1)
      }
      const element = binding.values[0]
      if (binding.writes > 0 || binding.values.length !== 1 || !ts.isBindingElement(element)) return undefined
      const pattern = element.parent
      if (!ts.isObjectBindingPattern(pattern) || !ts.isVariableDeclaration(pattern.parent) || element.dotDotDotToken) {
        return undefined
      }
      const from = pattern.parent.initializer && this.evaluate(pattern.parent.initializer, depth + 1)
      const key = element.propertyName ?? element.name
      if (from?.path === undefined || !ts.isIdentifier(key) && !ts.isStringLiteral(key)) return undefined
      const value = this.#member(from.path, key.text)
      return value?.path === undefined && value?.v === undefined && element.initializer !== undefined
        ? this.evaluate(element.initializer, depth + 1)
        : value
    } finally {
      this.evaluating.delete(binding)
    }
  }

  /** `Reflect.get(globalThis, "x")`, and a call of a function whose whole body is one returned expression. */
  #call(node, depth) {
    const callee = strip(node.expression)
    if (
      ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Reflect" &&
      callee.name.text === "get" && node.arguments.length === 2 && ts.isStringLiteralLike(node.arguments[1])
    ) {
      const base = this.evaluate(node.arguments[0], depth + 1)
      return base?.path === undefined ? undefined : this.#member(base.path, node.arguments[1].text)
    }
    if (node.questionDotToken !== undefined || ts.isOptionalChain(node)) {
      const value = this.evaluate(callee, depth + 1)
      if (value !== undefined && value.path === undefined && value.v === undefined) return { ...value, short: true }
    }
    if (!ts.isIdentifier(callee)) return undefined
    const init = this.program.resolve(callee)?.init
    if (init === undefined || !isFunction(init) || init.parameters.length > 0 || init.asteriskToken !== undefined) {
      return undefined
    }
    if (init.body !== undefined && !ts.isBlock(init.body)) return this.evaluate(init.body, depth + 1)
    const [only, ...more] = init.body?.statements ?? []
    return only !== undefined && more.length === 0 && ts.isReturnStatement(only) && only.expression !== undefined
      ? this.evaluate(only.expression, depth + 1)
      : undefined
  }

  #binary(node, next) {
    const operator = node.operatorToken.kind
    const left = next(node.left)
    if (operator === K.InKeyword) {
      const base = next(node.right)
      if (typeof left?.v !== "string" || base?.path === undefined) return undefined
      const type = this.#type([...base.path, left.v])
      return type === undefined ? undefined : { v: type !== "undefined", host: true }
    }
    if (operator === K.AmpersandAmpersandToken || operator === K.BarBarToken || operator === K.QuestionQuestionToken) {
      if (left === undefined) {
        // `unknown && false` is falsy whatever the left is; only truthiness survives.
        const right = operator === K.QuestionQuestionToken ? undefined : next(node.right)
        if (right !== undefined && isTruthy(right) === (operator === K.BarBarToken)) {
          return { v: operator === K.BarBarToken, host: right.host }
        }
        return undefined
      }
      const stops = operator === K.AmpersandAmpersandToken
        ? !isTruthy(left)
        : operator === K.BarBarToken
        ? isTruthy(left)
        : left.path !== undefined || left.v !== undefined && left.v !== null
      if (stops) return left
      const right = next(node.right)
      return right === undefined ? undefined : { ...right, host: right.host || left.host }
    }
    const right = next(node.right)
    if (left === undefined || right === undefined) return undefined
    const host = left.host || right.host
    const same = left.path !== undefined || right.path !== undefined
      ? left.path !== undefined && right.path !== undefined ? left.path.join(".") === right.path.join(".") : false
      : operator === K.EqualsEqualsToken || operator === K.ExclamationEqualsToken
      ? left.v == right.v
      : left.v === right.v
    if (operator === K.EqualsEqualsEqualsToken || operator === K.EqualsEqualsToken) return { v: same, host }
    if (operator === K.ExclamationEqualsEqualsToken || operator === K.ExclamationEqualsToken) return { v: !same, host }
    return undefined
  }

  /** What one name's code needs and reads: `{ edges, breaks, unknowns }`. */
  summary(node, handled) {
    let byMode = this.summaries.get(node.binding)
    if (byMode === undefined) this.summaries.set(node.binding, byMode = new Map())
    const key = `${node.member ?? ""}|${handled}`
    let found = byMode.get(key)
    if (found === undefined) {
      byMode.set(key, found = { edges: [], breaks: [], unknowns: [] })
      this.#summarise(node, handled, found)
    }
    return found
  }

  #summarise({ binding, member }, handled, out) {
    const { program } = this
    if (binding.namespace) {
      const values = member === undefined ? [...binding.members.values()] : [binding.members.get(member)]
      for (const value of values) if (value !== undefined) this.#walk(value, { deferred: false, handled: false }, out)
      return
    }
    const module = program.moduleBody(binding)
    if (module !== undefined) {
      // An ES module's names are the bundle's own, reached one by one; CommonJS exports are not told apart.
      const ranAtLoad = program.loadEvaluated.has(binding)
      if (!ranAtLoad || program.isCommonJs(binding)) this.#walk(module, { deferred: !ranAtLoad, handled: false }, out)
      return
    }
    for (const value of binding.values) {
      const target = strip(value)
      if (member !== undefined && binding.values.length === 1 && ts.isObjectLiteralExpression(target)) {
        const property = target.properties.find((each) => each.name !== undefined && each.name.text === member)
        const spread = target.properties.some((each) => ts.isSpreadAssignment(each))
        if (property !== undefined || !spread) {
          if (property !== undefined) this.#property(property, handled, out)
          continue
        }
      }
      // Protection crosses a call only into a plain function: a throw in an async one becomes its promise's.
      if (isFunction(target)) this.#function(target, this.#protects(handled, target), out)
      else this.#walk(value, { deferred: false, handled: false }, out)
    }
  }

  /** Whether a `try` around the call, `handled` being how it was called, catches what `node` throws. */
  #protects(handled, node) {
    return handled === "await" || handled === true && !this.#isAsync(node)
  }

  #isAsync(node) {
    return node.asteriskToken !== undefined ||
      (node.modifiers ?? []).some((modifier) => modifier.kind === K.AsyncKeyword)
  }

  #property(property, handled, out) {
    if (ts.isPropertyAssignment(property)) {
      const value = strip(property.initializer)
      if (isFunction(value)) this.#function(value, this.#protects(handled, value), out)
      else this.#walk(value, { deferred: false, handled: false }, out)
    } else if (ts.isShorthandPropertyAssignment(property)) {
      this.#read(property.name, { deferred: false, handled: false }, out)
    } else this.#function(property, this.#protects(handled, property), out)
  }

  #function(node, handled, out) {
    for (const parameter of node.parameters ?? []) this.#walk(parameter, { deferred: true, handled }, out)
    if (node.body !== undefined) this.#walk(node.body, { deferred: true, handled }, out)
  }

  #break(node, kind, needs, context, out) {
    if (!context.deferred || context.handled) return
    out.breaks.push({ kind, needs, position: node.getStart(this.program.source) })
  }

  #unknown(node, why, context, out) {
    if (!context.deferred) return
    out.unknowns.push({ why, position: node.getStart(this.program.source) })
  }

  /** A read of a name: an edge to the bundle's, or a question for the host. */
  #read(node, context, out, member, called = false) {
    const { program } = this
    const binding = ts.isShorthandPropertyAssignment(node.parent) && node.parent.name === node
      ? program.scopeOf(node).lookup(node.text)
      : program.resolve(node)
    if (binding === undefined) {
      if (node.text === "undefined" || node.text === "arguments" || node.text === "NaN" || node.text === "Infinity") return
      if (!this.ownGlobals.has(node.text) && this.#type([node.text]) === "undefined") {
        this.#break(node, "missing-global", node.text, context, out)
      }
      return
    }
    if (binding.scope !== program.top) return
    out.edges.push({
      node: { binding, member },
      handled: context.handled && called,
      position: node.getStart(program.source)
    })
  }

  #statements(statements, context, out) {
    for (const statement of statements) {
      if (ts.isIfStatement(statement)) {
        const condition = this.evaluate(statement.expression)
        this.#walk(statement, context, out)
        if (condition !== undefined && isTruthy(condition) && terminates(statement.thenStatement)) return
        if (
          condition !== undefined && !isTruthy(condition) && statement.elseStatement !== undefined &&
          terminates(statement.elseStatement)
        ) return
      } else {
        this.#walk(statement, context, out)
        if (terminates(statement)) {
          // Function declarations below still exist: they are hoisted, and reached only by a read.
          for (const later of statements.slice(statements.indexOf(statement) + 1)) {
            if (ts.isFunctionDeclaration(later)) this.#walk(later, context, out)
          }
          return
        }
      }
    }
  }

  #walk(node, context, out) {
    const { program } = this
    const visit = (child, inner = context) => child !== undefined && this.#walk(child, inner, out)
    if (isFunction(node)) {
      if (node.name !== undefined && ts.isComputedPropertyName(node.name)) visit(node.name.expression)
      // Called later, from wherever: an enclosing `try` no longer protects it.
      this.#function(node, false, out)
      return
    }
    switch (node.kind) {
      case K.Identifier:
        if (!program.isName(node)) this.#read(node, context, out)
        return
      case K.ShorthandPropertyAssignment:
        this.#read(node.name, context, out)
        return
      case K.PropertyDeclaration: {
        const isStatic = (node.modifiers ?? []).some((modifier) => modifier.kind === K.StaticKeyword)
        if (ts.isComputedPropertyName(node.name)) visit(node.name.expression)
        visit(node.initializer, isStatic ? context : { deferred: true, handled: false })
        return
      }
      case K.Block:
        this.#statements(node.statements, context, out)
        return
      case K.IfStatement: {
        const condition = this.evaluate(node.expression)
        visit(node.expression)
        if (condition === undefined) {
          visit(node.thenStatement)
          visit(node.elseStatement)
          return
        }
        const taken = isTruthy(condition) ? node.thenStatement : node.elseStatement
        if (taken !== undefined && condition.host && program.throws(taken)) {
          this.#break(taken, "refusal", node.expression.getText(program.source).slice(0, 80), context, out)
        }
        visit(taken)
        return
      }
      case K.ConditionalExpression: {
        const condition = this.evaluate(node.condition)
        visit(node.condition)
        if (condition === undefined || isTruthy(condition)) visit(node.whenTrue)
        if (condition === undefined || !isTruthy(condition)) visit(node.whenFalse)
        return
      }
      case K.BinaryExpression: {
        const operator = node.operatorToken.kind
        if (operator === K.AmpersandAmpersandToken || operator === K.BarBarToken || operator === K.QuestionQuestionToken) {
          const left = this.evaluate(node.left)
          visit(node.left)
          if (left !== undefined) {
            const stops = operator === K.AmpersandAmpersandToken
              ? !isTruthy(left)
              : operator === K.BarBarToken
              ? isTruthy(left)
              : left.path !== undefined || left.v !== undefined && left.v !== null
            if (stops) return
          }
          visit(node.right)
          return
        }
        break
      }
      case K.TypeOfExpression:
        if (ts.isIdentifier(strip(node.expression)) && program.resolve(strip(node.expression)) === undefined) return
        break
      case K.TryStatement: {
        const catches = node.catchClause !== undefined && !program.throws(node.catchClause.block)
        visit(node.tryBlock, catches ? { ...context, handled: true } : context)
        visit(node.catchClause?.block)
        visit(node.finallyBlock)
        return
      }
      case K.PropertyAccessExpression:
      case K.ElementAccessExpression: {
        const target = strip(node.expression)
        const key = this.#key(node, 0)
        if (ts.isElementAccessExpression(node)) visit(node.argumentExpression)
        const base = this.evaluate(target)
        if (base !== undefined && base.path === undefined && (base.v === undefined || base.v === null) && base.host) {
          // A free name that does not exist already breaks where it is read.
          const free = ts.isIdentifier(target) && program.resolve(target) === undefined
          if (!free && node.questionDotToken === undefined && !(base.short && ts.isOptionalChain(node))) {
            this.#break(node, "missing-member", target.getText(program.source).slice(0, 80), context, out)
          }
        }
        const written = ts.isBinaryExpression(node.parent) && node.parent.left === node &&
          node.parent.operatorToken.kind === K.EqualsToken
        if (base?.path?.length === 0 && key === undefined && !written) {
          this.#unknown(node, "computed global name", context, out)
        }
        if (ts.isIdentifier(target) && key !== undefined) {
          const called = ts.isCallExpression(node.parent) && node.parent.expression === node
          this.#read(target, context, out, key, called && ts.isAwaitExpression(node.parent.parent) ? "await" : called)
        } else visit(node.expression)
        return
      }
      case K.CallExpression:
      case K.NewExpression: {
        const callee = strip(node.expression)
        for (const argument of node.arguments ?? []) visit(argument)
        if (callee.kind === K.ImportKeyword) {
          this.#module(node, node.arguments[0], context, out)
          return
        }
        if (ts.isIdentifier(callee) && callee.text === "__require") {
          const argument = node.arguments[0]
          this.#break(node, "require", argument === undefined ? "require" : argument.getText(program.source).slice(0, 80), context, out)
          return
        }
        // What the callee reads off a global object it is handed is out of sight. `f.call(globalThis)` only names `this`.
        const binds = ts.isPropertyAccessExpression(callee) && /^(?:call|apply|bind)$/.test(callee.name.text)
        const reads = this.evaluate(node) !== undefined
        for (const argument of node.arguments ?? []) {
          if (!binds && !reads && this.evaluate(argument)?.path?.length === 0) {
            this.#unknown(argument, "the global object, handed to a call", context, out)
          }
        }
        const value = this.evaluate(callee)
        if (value?.path !== undefined) this.#hostCall(node, value.path, context, out)
        const optional = node.questionDotToken !== undefined || value?.short && ts.isOptionalChain(node)
        if (value !== undefined && value.path === undefined && value.host && value.v === undefined && !optional &&
          !(ts.isIdentifier(callee) && program.resolve(callee) === undefined)) {
          this.#break(node, "missing-function", callee.getText(program.source).slice(0, 80), context, out)
        }
        if (ts.isIdentifier(callee)) {
          this.#read(callee, context, out, undefined, ts.isAwaitExpression(node.parent) ? "await" : true)
        } else visit(node.expression)
        return
      }
    }
    ts.forEachChild(node, (child) => visit(child))
  }

  /** A host function the host has but may refuse to run. */
  #hostCall(node, path, context, out) {
    const name = path.join(".")
    const generates = name === "eval" || name === "Function" ||
      name === "setTimeout" && node.arguments?.[0] !== undefined && ts.isStringLiteralLike(node.arguments[0])
    if (generates && this.host.can("codegen") === false) {
      this.#break(node, "forbidden", `${name}: code from strings`, context, out)
    }
    if (/^WebAssembly\.(?:compile|Module|instantiate)$/.test(name) && this.host.can("wasmCompile") === false) {
      this.#break(node, "forbidden", `${name}: WebAssembly from bytes`, context, out)
    }
  }

  #module(node, argument, context, out) {
    if (argument === undefined || !ts.isStringLiteralLike(argument)) {
      this.#unknown(node, `import(${argument?.getText(this.program.source).slice(0, 60) ?? ""})`, context, out)
      return
    }
    if (this.host.module(argument.text) === false) {
      this.#break(node, "missing-module", argument.text, context, out)
    }
  }

  /** The verdict for one place of the surface, with the shortest path to its first problem of each kind. */
  verdict(start) {
    const seen = new Map()
    const queue = [{ node: start, handled: false, parent: undefined, position: undefined }]
    const breaks = new Map()
    const unknowns = new Map()
    for (let index = 0; index < queue.length; index++) {
      const step = queue[index]
      const id = `${step.node.member ?? ""}|${step.handled}`
      let modes = seen.get(step.node.binding)
      if (modes === undefined) seen.set(step.node.binding, modes = new Set())
      // Reached whole and unprotected covers every other way of reaching it.
      if (modes.has(id) || modes.has("|false")) continue
      modes.add(id)
      const { edges, breaks: found, unknowns: unclear } = this.summary(step.node, step.handled)
      for (const each of found) {
        const key = `${each.kind} ${each.needs}`
        if (!breaks.has(key)) breaks.set(key, { ...each, via: step })
      }
      for (const each of unclear) if (!unknowns.has(each.why)) unknowns.set(each.why, { ...each, via: step })
      for (const edge of edges) queue.push({ ...edge, parent: step })
    }
    const problems = [...breaks.values()]
    const open = [...unknowns.values()]
    return {
      verdict: problems.length > 0 ? "breaks" : open.length > 0 ? "unknown" : "runs",
      breaks: problems.map((each) => ({ ...each, via: undefined, chain: this.#chain(each) })),
      unknowns: open.map((each) => ({ ...each, via: undefined, chain: this.#chain(each) })),
      reached: seen.size
    }
  }

  #chain({ position, via }) {
    const chain = [{ name: undefined, position }]
    for (let step = via; step !== undefined; step = step.parent) {
      chain[0].name = step.node.binding.name + (step.node.member === undefined ? "" : `.${step.node.member}`)
      if (step.parent !== undefined) chain.unshift({ name: undefined, position: step.position })
    }
    return chain
  }
}
