/**
 * Reads a flow's description, visibility and input schema from syntax, without running the module.
 *
 * The evaluator builds real Effect schemas by calling a fixed set of `effect/Schema` constructors on literal
 * arguments. It follows top-level constants, spreads, imports, and helper functions that only return an expression.
 * Anything else is {@link Opaque}: the catalog says so and loads that one flow to learn its schema. What it
 * builds is only ever listed. A call is always decoded by the schema of the module that runs.
 */
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import type { Module, Node } from "./module.ts"

export class Opaque extends Error {}

export interface Declaration {
  readonly tag: string | undefined
  readonly description: string | undefined
  readonly modelInvocable: boolean
  /** Absent when it could only be learned by running the module, for the reason given. */
  readonly input: JsonSchema | undefined
  readonly opaque: string | undefined
}

export interface JsonSchema {
  readonly schema: Record<string, unknown>
  readonly definitions: Record<string, unknown>
}

/** The JSON Schema `@smthrs/fs` would derive from a loaded schema (`internal/SchemaBridge.vibe`). */
export const toJson = (schema: Schema.Top): JsonSchema => {
  const { definitions, schema: body } = Schema.toJsonSchemaDocument(schema, { onExcessProperty: "error" })
  return JSON.parse(JSON.stringify({ schema: body, definitions }))
}

/** Finds the module a specifier names, or `undefined` when this reader cannot see it. */
export type Resolve = (from: string, specifier: string) => Module | undefined

const constructors = new Set([
  "Array", "Class", "Literal", "Literals", "NonEmptyArray", "NullOr", "NullishOr", "Record", "Struct", "TaggedStruct",
  "Tuple", "Union", "UndefinedOr", "UniqueArray", "annotate", "annotateKey", "brand", "check", "fromJsonString",
  "makeFilter", "mutable", "mutableKey", "optional", "optionalKey", "withConstructorDefault", "withDecodingDefault",
  "withDecodingDefaultKey", "withDecodingDefaultType", "withDecodingDefaultTypeKey"
])
const schemaMethods = new Set(["annotate", "annotateKey", "check", "pipe"])
const schemaFields = new Set(["fields", "literals", "members"])

/** `effect/Schema` itself, as a value the evaluated program can name. */
const schemaModule = Symbol("effect/Schema")
/** `effect/Effect`, of which only `succeed` is known: it holds the default of a field. */
const effectModule = Symbol("effect/Effect")

/** A function the module wrote. It is applied by evaluating its expression; a custom filter never is. */
class Written {
  readonly module: Module
  readonly node: Node
  readonly scope: Scope
  constructor(module: Module, node: Node, scope: Scope) {
    this.module = module
    this.node = node
    this.scope = scope
  }
}
/** Parameters in effect, innermost first. */
type Scope = ReadonlyMap<string, unknown>
const noScope: Scope = new Map()
const maximumSteps = 100_000

/** The global constants schemas use as bounds. */
const globals: Readonly<Record<string, unknown>> = {
  Infinity,
  NaN,
  Number: {
    MAX_SAFE_INTEGER: Number.MAX_SAFE_INTEGER,
    MIN_SAFE_INTEGER: Number.MIN_SAFE_INTEGER,
    MAX_VALUE: Number.MAX_VALUE
  }
}

const isFunction = (node: Node) =>
  node.type === "ArrowFunctionExpression" || node.type === "FunctionExpression" || node.type === "FunctionDeclaration"

/** The expression a function returns, when returning it is all the function does. */
const returned = (node: Node): Node | undefined =>
  node.async || node.generator
    ? undefined
    : node.body.type !== "BlockStatement"
    ? node.body
    : node.body.body.length === 1 && node.body.body[0].type === "ReturnStatement"
    ? node.body.body[0].argument ?? undefined
    : undefined

export class Evaluator {
  readonly #resolve: Resolve
  readonly #values = new Map<Node, unknown>()
  readonly #open = new Set<Node>()
  #steps = 0

  constructor(resolve: Resolve) {
    this.#resolve = resolve
  }

  #refuse(module: Module, node: Node | undefined, what: string): never {
    const start = node?.loc?.start
    throw new Opaque(`${what} at ${module.file}${start === undefined ? "" : `:${start.line}:${start.column + 1}`}`)
  }

  #exported(from: Module, name: string, node: Node): unknown {
    const binding = from.exports.get(name)
    if (binding === undefined && name === "default" && from.default !== undefined) return this.value(from, from.default)
    if (binding !== undefined) return this.#bound(from, binding, node)
    for (const specifier of from.starFrom) {
      const next = this.#resolve(from.file, specifier)
      if (next !== undefined && next.exports.has(name)) return this.#exported(next, name, node)
    }
    return this.#refuse(from, node, `No readable export "${name}"`)
  }

  #bound(module: Module, binding: NonNullable<ReturnType<Module["bindings"]["get"]>>, node: Node): unknown {
    if (binding.kind === "value") return this.value(module, binding.node)
    if (binding.kind === "class") {
      const known = this.#values.get(binding.node)
      if (known !== undefined) return known
      if (!binding.node.superClass) return this.#refuse(module, binding.node, "A class that extends no schema")
      const parent = this.value(module, binding.node.superClass)
      if (typeof parent !== "function" || !Schema.isSchema(parent)) {
        return this.#refuse(module, binding.node, "A class that extends no schema")
      }
      const made = class extends (parent as unknown as new() => object) {}
      this.#values.set(binding.node, made)
      return made
    }
    const { from, imported } = binding
    if (from === "effect/Schema") {
      return imported === "*" ? schemaModule : this.#member(module, schemaModule, imported, node)
    }
    if (from === "effect" && imported === "Schema") return schemaModule
    if ((from === "effect" && imported === "Effect") || (from === "effect/Effect" && imported === "*")) return effectModule
    const next = /^effect(?:\/|$)/.test(from) ? undefined : this.#resolve(module.file, from)
    if (next === undefined) return this.#refuse(module, node, `A value from "${from}", which this reader cannot see,`)
    if (imported === "*") {
      const names = new Set([...next.exports.keys()])
      return new Proxy({}, {
        get: (_target, key) => names.has(String(key)) ? this.#exported(next, String(key), node) : undefined,
        has: (_target, key) => names.has(String(key))
      })
    }
    return this.#exported(next, imported, node)
  }

  #member(module: Module, target: unknown, key: string, node: Node): unknown {
    if (target === schemaModule) {
      const value = (Schema as unknown as Record<string, unknown>)[key]
      if (Schema.isSchema(value)) return value
      if (typeof value === "function" && (constructors.has(key) || /^is[A-Z]/.test(key))) return value
      return this.#refuse(module, node, `Schema.${key}`)
    }
    if (target === effectModule) {
      return key === "succeed" ? Effect.succeed : this.#refuse(module, node, `Effect.${key}`)
    }
    if (Schema.isSchema(target)) {
      if (schemaFields.has(key) && key in target) return (target as unknown as Record<string, unknown>)[key]
      return this.#refuse(module, node, `.${key} on a schema`)
    }
    if (target !== null && typeof target === "object" && (Object.hasOwn(target, key) || key in target)) {
      return (target as Record<string, unknown>)[key]
    }
    return this.#refuse(module, node, `The unknown property "${key}"`)
  }

  #key(module: Module, node: Node, computed: boolean, scope: Scope): string {
    if (!computed && node.type === "Identifier") return node.name
    return String(this.value(module, node, scope))
  }

  #arguments(module: Module, nodes: ReadonlyArray<Node>, scope: Scope): Array<unknown> {
    return nodes.flatMap((node) =>
      node.type === "SpreadElement"
        ? this.value(module, node.argument, scope) as Array<unknown>
        : [this.value(module, node, scope)]
    )
  }

  #call(module: Module, node: Node, scope: Scope): unknown {
    const { callee } = node
    if (callee.type === "MemberExpression" && !callee.computed) {
      const target = this.value(module, callee.object, scope)
      if (Schema.isSchema(target) && schemaMethods.has(callee.property.name)) {
        const list = this.#arguments(module, node.arguments, scope)
        if (list.some((item) => item instanceof Written)) {
          return this.#refuse(module, node, "A function applied to a schema")
        }
        return (target as unknown as Record<string, (...input: Array<unknown>) => unknown>)[callee.property.name]!(...list)
      }
      if (Array.isArray(target) && callee.property.name === "join") {
        return target.join(...this.#arguments(module, node.arguments, scope) as [string])
      }
      return this.#apply(module, node, this.#member(module, target, callee.property.name, callee), scope)
    }
    // Helper functions, constructors imported by name, and `Schema.Class<Self>("id")({ ... })`.
    return this.#apply(module, node, this.value(module, callee, scope), scope)
  }

  #apply(module: Module, node: Node, target: unknown, scope: Scope): unknown {
    const list = this.#arguments(module, node.arguments, scope)
    if (target instanceof Written) {
      const body = returned(target.node)
      if (body === undefined) return this.#refuse(module, node, "A function that does more than return an expression")
      const inner = new Map(target.scope)
      for (const [index, parameter] of (target.node.params as ReadonlyArray<Node>).entries()) {
        if (parameter.type !== "Identifier") return this.#refuse(module, parameter, "A function with patterned parameters")
        inner.set(parameter.name, list[index])
      }
      return this.value(target.module, body, inner)
    }
    if (typeof target !== "function") return this.#refuse(module, node, "A call this reader does not evaluate")
    return this.#construct(module, node, target, list)
  }

  #construct(module: Module, node: Node, constructor: Function, list: Array<unknown>): unknown {
    // A custom filter adds nothing to a listing, so it stands for itself without being run.
    if (constructor === Schema.makeFilter) list[0] = () => true
    if (list.some((item) => item instanceof Written)) return this.#refuse(module, node, "A function inside a schema")
    try {
      return constructor(...list)
    } catch (error) {
      return this.#refuse(module, node, `A schema that cannot be built (${(error as Error).message})`)
    }
  }

  value(module: Module, node: Node, scope: Scope = noScope): unknown {
    if (++this.#steps > maximumSteps) return this.#refuse(module, node, "Too much to evaluate")
    // Inside a function the same syntax means something else at every call.
    if (scope.size > 0) return this.#evaluate(module, node, scope)
    if (this.#values.has(node)) return this.#values.get(node)
    if (this.#open.has(node)) return this.#refuse(module, node, "A value defined by itself")
    this.#open.add(node)
    try {
      const value = this.#evaluate(module, node, scope)
      this.#values.set(node, value)
      return value
    } finally {
      this.#open.delete(node)
    }
  }

  #evaluate(module: Module, node: Node, scope: Scope): unknown {
    switch (node.type) {
      case "StringLiteral":
      case "NumericLiteral":
      case "BooleanLiteral":
        return node.value
      case "NullLiteral":
        return null
      case "BigIntLiteral":
        return BigInt(node.value)
      case "RegExpLiteral":
        return new RegExp(node.pattern, node.flags)
      case "TemplateLiteral":
        return node.quasis.map((part: Node, index: number) =>
          part.value.cooked + (index < node.expressions.length ? String(this.#text(module, node.expressions[index], scope)) : "")
        ).join("")
      case "TSAsExpression":
      case "TSSatisfiesExpression":
      case "TSNonNullExpression":
      case "TSTypeAssertion":
      case "TSInstantiationExpression":
      case "ParenthesizedExpression":
        return this.value(module, node.expression, scope)
      case "UnaryExpression": {
        const value = this.value(module, node.argument, scope)
        if (node.operator === "-" && typeof value === "number") return -value
        if (node.operator === "!" && typeof value === "boolean") return !value
        break
      }
      case "BinaryExpression": {
        const left = this.value(module, node.left, scope)
        const right = this.value(module, node.right, scope)
        if (typeof left === "number" && typeof right === "number") {
          if (node.operator === "+") return left + right
          if (node.operator === "-") return left - right
          if (node.operator === "*") return left * right
          if (node.operator === "/") return left / right
          if (node.operator === "**") return left ** right
        }
        if (node.operator === "+" && (typeof left === "string" || typeof right === "string")) {
          return String(left) + String(right)
        }
        break
      }
      case "Identifier": {
        if (scope.has(node.name)) return scope.get(node.name)
        if (node.name === "undefined") return undefined
        const binding = module.bindings.get(node.name)
        if (binding === undefined && Object.hasOwn(globals, node.name)) return globals[node.name]
        if (binding === undefined) return this.#refuse(module, node, `The unknown name "${node.name}"`)
        return this.#bound(module, binding, node)
      }
      case "ArrayExpression":
        if (node.elements.includes(null)) break
        return this.#arguments(module, node.elements, scope)
      case "ObjectExpression": {
        const output: Record<string, unknown> = {}
        for (const item of node.properties) {
          if (item.type === "SpreadElement") Object.assign(output, this.value(module, item.argument, scope))
          else if (item.type === "ObjectProperty") {
            output[this.#key(module, item.key, item.computed, scope)] = this.value(module, item.value, scope)
          } else return this.#refuse(module, item, "A method")
        }
        return output
      }
      case "MemberExpression":
        return this.#member(
          module,
          this.value(module, node.object, scope),
          this.#key(module, node.property, node.computed, scope),
          node
        )
      case "CallExpression":
        return this.#call(module, node, scope)
      default:
        if (isFunction(node)) return new Written(module, node, scope)
    }
    return this.#refuse(module, node, `Unsupported syntax (${node.type})`)
  }

  #text(module: Module, node: Node, scope: Scope): string | number {
    const value = this.value(module, node, scope)
    return typeof value === "string" || typeof value === "number" ? value : this.#refuse(module, node, "A value in text")
  }
}

const casts = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"])

/** The declaration object a default export names: `Flow.make(tag, {...})` or a plain record. */
const locate = (
  module: Module,
  node: Node | undefined,
  seen: Set<Node> = new Set()
): { readonly tag: Node | undefined; readonly options: Node } | undefined => {
  if (node === undefined || seen.has(node)) return undefined
  seen.add(node)
  if (casts.has(node.type)) return locate(module, node.expression, seen)
  if (node.type === "ObjectExpression") return { tag: undefined, options: node }
  if (node.type === "Identifier") {
    const binding = module.bindings.get(node.name)
    return binding?.kind === "value" ? locate(module, binding.node, seen) : undefined
  }
  if (node.type !== "CallExpression" || node.callee.type !== "MemberExpression") return undefined
  if (node.callee.property.name === "make" && node.arguments[1]?.type === "ObjectExpression") {
    return { tag: node.arguments[0], options: node.arguments[1] }
  }
  // `Flow.make(...).annotate(...)`
  return locate(module, node.callee.object, seen)
}

/** What a flow module declares, or `undefined` when its default export is not a declaration this reader knows. */
export const declarationOf = (module: Module, resolve: Resolve): Declaration | undefined => {
  const found = locate(module, module.default)
  if (found === undefined) return undefined
  const evaluator = new Evaluator(resolve)
  const properties = new Map<string, Node>()
  let spread = false
  for (const item of found.options.properties as ReadonlyArray<Node>) {
    if (item.type === "ObjectProperty" && !item.computed) properties.set(item.key.name ?? String(item.key.value), item.value)
    else if (item.type === "SpreadElement") spread = true
  }
  const attempt = (node: Node | undefined): unknown => {
    if (node === undefined) return undefined
    try {
      return evaluator.value(module, node)
    } catch (error) {
      if (error instanceof Opaque) return undefined
      throw error
    }
  }
  const text = (value: unknown) => typeof value === "string" ? value : undefined
  const invocable = attempt(properties.get("modelInvocable"))
  const base = {
    tag: text(attempt(found.tag)),
    description: text(attempt(properties.get("description"))),
    modelInvocable: typeof invocable === "boolean" ? invocable : attempt(properties.get("disableModelInvocation")) !== true
  }
  if (spread) return { ...base, input: undefined, opaque: `Declared with an object spread in ${module.file}` }
  const payload = properties.get("payload") ?? properties.get("input")
  try {
    const value = payload === undefined ? {} : evaluator.value(module, payload)
    const schema = Schema.isSchema(value) ? value : Schema.Struct(value as Schema.Struct.Fields)
    return { ...base, input: toJson(schema as Schema.Top), opaque: undefined }
  } catch (error) {
    return { ...base, input: undefined, opaque: (error as Error).message }
  }
}
