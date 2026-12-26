/** Reading a syntax tree: names, scopes, hashes and the writes a method name implies. */
import { createHash } from "node:crypto"

export interface Ast {
  readonly type: string
  readonly start: number
  readonly end: number
  readonly [key: string]: unknown
}

/** A name used by some code, with the member read from it when that is static. */
export interface Reference {
  readonly name: string
  readonly member: string | undefined
}

export const sha = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 32)

const isAst = (value: unknown): value is Ast =>
  typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string"

export const isFunction = (node: Ast): boolean =>
  node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression"

export const child = (node: Ast, key: string): Ast | undefined => isAst(node[key]) ? node[key] as Ast : undefined
export const nameOf = (node: Ast | undefined): string | undefined =>
  node?.type === "Identifier" ? node["name"] as string : node?.type === "Literal" ? String(node["value"]) : undefined

export const children = (node: Ast): Array<Ast> => {
  const found: Array<Ast> = []
  for (const key of Object.keys(node)) {
    const value = node[key]
    if (isAst(value)) found.push(value)
    else if (Array.isArray(value)) { for (const item of value) if (isAst(item)) found.push(item) }
  }
  return found
}

/** Children in expression position, leaving out names that are not variables. */
export const operands = (node: Ast): Array<Ast> => {
  if (node.type === "MemberExpression" && node["computed"] !== true) return [child(node, "object")!]
  if (
    (node.type === "Property" || node.type === "MethodDefinition" || node.type === "PropertyDefinition") &&
    node["computed"] !== true
  ) {
    const value = child(node, "value")
    return value === undefined ? [] : [value]
  }
  if (node.type === "LabeledStatement") return [child(node, "body")!]
  if (node.type === "BreakStatement" || node.type === "ContinueStatement") return []
  return children(node)
}

/** The tree as text. `bodies: false` replaces the body of every function inside it. */
export const print = (node: Ast, bodies: boolean, root = true): string => {
  const hollow = !bodies && !root && isFunction(node)
  const parts: Array<string> = []
  for (const key of Object.keys(node)) {
    if (key === "start" || key === "end" || key === "raw") continue
    if (hollow && key === "body") continue
    const value = node[key]
    if (isAst(value)) parts.push(`${key}:${print(value, bodies, false)}`)
    else if (Array.isArray(value)) {
      parts.push(`${key}:[${value.map((item) => isAst(item) ? print(item, bodies, false) : JSON.stringify(item ?? null)).join(",")}]`)
    } else if (typeof value === "bigint" || value instanceof RegExp) parts.push(`${key}:${String(value)}`)
    else if (value !== undefined) parts.push(`${key}:${JSON.stringify(value)}`)
  }
  return `{${parts.join(";")}}`
}

/** Names a node declares for the code inside it. */
const scopeOf = (node: Ast): ReadonlySet<string> | undefined => {
  const names = new Set<string>()
  const declared = (inner: Ast | undefined): void => {
    if (inner?.type === "VariableDeclaration") {
      for (const item of inner["declarations"] as Array<Ast>) for (const name of patternNames(child(item, "id"))) names.add(name)
    } else if (inner?.type === "FunctionDeclaration" || inner?.type === "ClassDeclaration") names.add(nameOf(child(inner, "id"))!)
  }
  if (isFunction(node)) {
    for (const parameter of node["params"] as Array<Ast>) for (const name of patternNames(parameter)) names.add(name)
    if (node.type === "FunctionExpression") { const own = nameOf(child(node, "id")); if (own !== undefined) names.add(own) }
    const hoisted = (inner: Ast): void => {
      if (inner.type === "VariableDeclaration" && inner["kind"] === "var") declared(inner)
      for (const next of children(inner)) if (!isFunction(next)) hoisted(next)
    }
    hoisted(child(node, "body")!)
  } else if (node.type === "BlockStatement") {
    for (const item of node["body"] as Array<Ast>) if (!(item.type === "VariableDeclaration" && item["kind"] === "var")) declared(item)
  } else if (node.type === "ForStatement") declared(child(node, "init"))
  else if (node.type === "ForOfStatement" || node.type === "ForInStatement") declared(child(node, "left"))
  else if (node.type === "CatchClause") for (const name of patternNames(child(node, "param"))) names.add(name)
  else return undefined
  return names
}

export type Scopes = ReadonlyArray<ReadonlySet<string>>
export const enter = (node: Ast, scopes: Scopes): Scopes => {
  const own = scopeOf(node)
  return own === undefined || own.size === 0 ? scopes : [...scopes, own]
}
export const isLocal = (name: string, scopes: Scopes): boolean => scopes.some((scope) => scope.has(name))

export const references = (root: Ast, bodies: boolean): Array<Reference> => {
  const found = new Map<string, Reference>()
  const visit = (node: Ast, top: boolean, outer: Scopes): void => {
    if (node.type === "Identifier") {
      const name = node["name"] as string
      if (!isLocal(name, outer)) found.set(name, { name, member: undefined })
      return
    }
    if (node.type === "MemberExpression" && node["computed"] !== true) {
      const object = child(node, "object")!
      if (object.type === "Identifier") {
        const name = object["name"] as string
        const member = child(node, "property")!["name"] as string
        if (!isLocal(name, outer)) found.set(`${name}.${member}`, { name, member })
        return
      }
    }
    const scopes = enter(node, outer)
    if (!top && !bodies && isFunction(node)) {
      for (const parameter of node["params"] as Array<Ast>) visit(parameter, false, scopes)
      return
    }
    for (const next of operands(node)) visit(next, false, scopes)
  }
  visit(root, true, [])
  return [...found.values()].sort((a, b) => `${a.name}.${a.member}` < `${b.name}.${b.member}` ? -1 : 1)
}

export const patternNames = (node: Ast | undefined, out: Array<string> = []): Array<string> => {
  if (node === undefined) return out
  if (node.type === "Identifier") out.push(node["name"] as string)
  else if (node.type === "Property") patternNames(child(node, "value"), out)
  else if (node.type === "AssignmentPattern") patternNames(child(node, "left"), out)
  else for (const next of children(node)) patternNames(next, out)
  return out
}

/** Constructors and calls that read their arguments and run no project code. */
const inertCall = (node: Ast): boolean => {
  const callee = child(node, "callee")
  if (callee === undefined) return false
  if (node.type === "NewExpression") {
    return callee.type === "Identifier" && /^(Map|Set|WeakMap|WeakSet|(Uint|Int|Float|BigInt|BigUint)\w*Array)$/.test(callee["name"] as string)
  }
  return callee.type === "MemberExpression" && nameOf(child(callee, "object")) === "Object" &&
    nameOf(child(callee, "property")) === "freeze"
}

export const runsCode = (node: Ast, top = true): boolean => {
  if (!top && isFunction(node)) return (node["params"] as Array<Ast>).some((parameter) => runsCode(parameter, false))
  if (node.type === "StaticBlock" || node.type === "TaggedTemplateExpression" || node.type === "AwaitExpression") return true
  if ((node.type === "CallExpression" || node.type === "NewExpression") && !inertCall(node)) return true
  return children(node).some((next) => runsCode(next, false))
}

export const mutating = /^(set|add|push|unshift|pop|shift|splice|delete|clear|sort|reverse|fill|copyWithin)$/

export const rootName = (node: Ast | undefined): string | undefined => {
  let current = node
  while (current?.type === "MemberExpression") current = child(current, "object")
  return nameOf(current)
}

export const arrowEnd = (code: string, from: number, to: number): number => {
  // Between the last parameter and the body only `)`, `=>`, `(`, blanks and comments can appear.
  const gap = code.slice(from, to).replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (comment) => " ".repeat(comment.length))
  return from + gap.indexOf("=>") + 2
}
