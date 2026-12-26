/**
 * The project's code as a graph of declarations and functions.
 *
 * Every hash is taken over the syntax tree, so comments, formatting and type
 * annotations are not part of it. A function's body is a separate node from the
 * declaration that holds it: a reader can depend on "this name still refers to
 * that function" without depending on what the function does.
 */
import { parse } from "acorn"
import { readFileSync } from "node:fs"
import { findPackageJSON, stripTypeScriptTypes } from "node:module"
import { extname, relative } from "node:path"
import { fileURLToPath } from "node:url"
import {
  type Ast, arrowEnd, child, children, enter, isFunction, isLocal, mutating, nameOf, operands, patternNames, print, references, rootName, runsCode, sha,
  type Reference, type Scopes
} from "./Syntax.ts"

export interface FunctionNode {
  readonly id: string
  readonly probe: number
  readonly ast: Ast
  readonly module: ModuleNode
  readonly owner: Declaration
  readonly parent: FunctionNode | undefined
  /** Reads a variable of an enclosing function. */
  readonly captures: boolean
  /** Runs code this index cannot see: `eval`, `Function`, `require`, a computed `import()`. */
  readonly opaque: boolean
}

/** One top-level declaration, or one top-level statement run for its effect. */
export interface Declaration {
  readonly id: string
  readonly module: ModuleNode
  readonly names: ReadonlyArray<string>
  readonly ast: Ast
  readonly line: number
  readonly endLine: number
  readonly isFunction: boolean
  /** Its initializer runs project or package code at import time. */
  readonly computed: boolean
  readonly effect: boolean
}

/** Code that changes one piece of state after it is declared. */
interface Writers {
  readonly functions: Set<FunctionNode>
  /** Top-level statements, which run on import. */
  readonly statements: Set<Declaration>
}

/** The state every module shares: built-ins, `globalThis`, `process`. */
export const shared = "(shared)"

type Link = { readonly module: string; readonly name: string }

export interface ModuleNode {
  readonly url: string
  readonly path: string
  readonly digest: string
  readonly parsed: boolean
  readonly declarations: Map<string, Declaration>
  readonly all: Array<Declaration>
  readonly imports: Map<string, Link>
  readonly exports: Map<string, Link | string>
  readonly stars: Array<string>
  readonly specifiers: Array<string>
}

/** This directory: the tracer never traces itself. */
export const library = new URL(".", import.meta.url).href

export class Program {
  readonly modules = new Map<string, ModuleNode>()
  readonly functions: Array<FunctionNode> = []
  readonly resolutions = new Map<string, Map<string, string>>()
  readonly root: string
  private readonly nested = new Map<Ast, FunctionNode>()
  private readonly hashes = new Map<string, string>()
  private readonly byId = new Map<string, FunctionNode | Declaration>()
  private writes: Map<string, Writers> | undefined
  private readonly packages = new Map<string, string>()

  constructor(root: string) {
    this.root = root
  }

  resolved(parent: string, specifier: string, url: string): void {
    let known = this.resolutions.get(parent)
    if (known === undefined) this.resolutions.set(parent, known = new Map())
    known.set(specifier, url)
  }

  isProject(url: string): boolean {
    return url.startsWith("file:") && !url.includes("/node_modules/") && !url.startsWith(library)
  }

  /** Indexes one module and returns its source with a probe at every function entry. */
  load(url: string, source: string): string {
    const file = fileURLToPath(url)
    const path = relative(this.root, file)
    const module: ModuleNode = {
      url, path, digest: sha(source), parsed: false,
      declarations: new Map(), all: [], imports: new Map(), exports: new Map(), stars: [], specifiers: []
    }
    this.modules.set(url, module)
    this.hashes.clear()
    this.writes = undefined
    const extension = extname(file)
    if (![".ts", ".mts", ".js", ".mjs"].includes(extension)) return source
    const code = extension.endsWith("ts") ? stripTypeScriptTypes(source) : source
    const ast = parse(code, { ecmaVersion: "latest", sourceType: "module", locations: false, allowHashBang: true }) as unknown as Ast
    ;(module as { parsed: boolean }).parsed = true
    ;(module as { digest: string }).digest = sha(print(ast, true))
    const starts = [0]
    for (let at = code.indexOf("\n"); at !== -1; at = code.indexOf("\n", at + 1)) starts.push(at + 1)
    const lineAt = (position: number): number => {
      let low = 0
      let high = starts.length - 1
      while (low < high) {
        const middle = (low + high + 1) >> 1
        if (starts[middle]! <= position) low = middle
        else high = middle - 1
      }
      return low + 1
    }
    const inserts: Array<readonly [number, string]> = []
    let effects = 0
    const declare = (names: ReadonlyArray<string>, node: Ast, value: Ast | undefined, effect = false): void => {
      const label = names[0] ?? `effect${effects++}`
      const declaration: Declaration = {
        id: `${path}#${label}`, module, names, ast: node, line: lineAt(node.start), endLine: lineAt(node.end), effect,
        isFunction: value !== undefined && isFunction(value),
        computed: node.type === "FunctionDeclaration" ? false : runsCode(value !== undefined && isFunction(value) ? { type: "Wrap", start: 0, end: 0, value } : node, false)
      }
      for (const name of names) module.declarations.set(name, declaration)
      module.all.push(declaration)
      this.byId.set(declaration.id, declaration)
      this.functionsIn(declaration, node, code, inserts)
    }
    const statement = (node: Ast): void => {
      if (node.type === "ImportDeclaration") {
        const from = child(node, "source")!["value"] as string
        module.specifiers.push(from)
        for (const item of node["specifiers"] as Array<Ast>) {
          const local = nameOf(child(item, "local"))!
          const name = item.type === "ImportSpecifier" ? nameOf(child(item, "imported"))! : item.type === "ImportDefaultSpecifier" ? "default" : "*"
          module.imports.set(local, { module: from, name })
        }
      } else if (node.type === "ExportAllDeclaration") {
        const from = child(node, "source")!["value"] as string
        module.specifiers.push(from)
        const as = nameOf(child(node, "exported"))
        if (as === undefined) module.stars.push(from)
        else module.exports.set(as, { module: from, name: "*" })
      } else if (node.type === "ExportNamedDeclaration") {
        const declaration = child(node, "declaration")
        if (declaration !== undefined) {
          statement(declaration)
          const names = declaration.type === "VariableDeclaration"
            ? (declaration["declarations"] as Array<Ast>).flatMap((item) => patternNames(child(item, "id")))
            : [nameOf(child(declaration, "id"))!]
          for (const name of names) module.exports.set(name, name)
        }
        const from = child(node, "source")?.["value"] as string | undefined
        if (from !== undefined) module.specifiers.push(from)
        for (const item of node["specifiers"] as Array<Ast>) {
          const local = nameOf(child(item, "local"))!
          module.exports.set(nameOf(child(item, "exported"))!, from === undefined ? local : { module: from, name: local })
        }
      } else if (node.type === "ExportDefaultDeclaration") {
        const value = child(node, "declaration")!
        declare(["default", ...patternNames(child(value, "id"))], value, value)
        module.exports.set("default", "default")
      } else if (node.type === "VariableDeclaration") {
        for (const item of node["declarations"] as Array<Ast>) declare(patternNames(child(item, "id")), item, child(item, "init"))
      } else if (node.type === "FunctionDeclaration" || node.type === "ClassDeclaration") {
        declare([nameOf(child(node, "id"))!], node, node)
      } else if (node.type !== "EmptyStatement") declare([], node, undefined, true)
    }
    for (const node of ast["body"] as Array<Ast>) statement(node)
    inserts.sort((a, b) => a[0] - b[0])
    let out = ""
    let at = 0
    for (const [position, text] of inserts) {
      out += code.slice(at, position) + text
      at = position
    }
    // Every probe is inserted on the line it belongs to, so stack traces keep their line numbers.
    return out + code.slice(at)
  }

  private functionsIn(owner: Declaration, root: Ast, code: string, inserts: Array<readonly [number, string]>): void {
    const visit = (node: Ast, parent: FunctionNode | undefined, scopes: ReadonlyArray<ReadonlySet<string>>, label: string, count: { n: number }): void => {
      if (!isFunction(node)) {
        const key = nameOf(child(node, "key")) ?? nameOf(child(node, "id"))
        for (const next of children(node)) visit(next, parent, scopes, key === undefined ? label : `${label}.${key}`, count)
        return
      }
      const probe = this.functions.length
      const free = references(node, true)
      const own = new Set<string>()
      const locals = (inner: Ast, top: boolean): void => {
        if (inner.type === "VariableDeclarator" || inner.type === "CatchClause") {
          for (const name of patternNames(child(inner, inner.type === "CatchClause" ? "param" : "id"))) own.add(name)
        }
        if (isFunction(inner) || inner.type === "ClassDeclaration") {
          const name = nameOf(child(inner, "id"))
          if (name !== undefined) own.add(name)
          if (isFunction(inner)) for (const parameter of inner["params"] as Array<Ast>) for (const item of patternNames(parameter)) own.add(item)
          if (!top) return
        }
        for (const next of children(inner)) locals(next, false)
      }
      locals(node, true)
      const usesThis = (inner: Ast, top: boolean): boolean =>
        inner.type === "ThisExpression" || inner.type === "Super" || nameOf(inner) === "arguments" ||
        (top || inner.type === "ArrowFunctionExpression" || !isFunction(inner)) && operands(inner).some((next) => usesThis(next, false))
      const hidden = (inner: Ast): boolean =>
        inner.type === "ImportExpression" && child(inner, "source")?.type !== "Literal" ||
        inner.type === "CallExpression" && ["eval", "require", "Function", "createRequire"].includes(nameOf(child(inner, "callee")) ?? "") ||
        inner.type === "NewExpression" && nameOf(child(inner, "callee")) === "Function" ||
        operands(inner).some((next) => !isFunction(next) && hidden(next))
      const enclosing = scopes.length > 0
      const entry: FunctionNode = {
        id: `${owner.id}/${parent === undefined ? "" : `${parent.id.slice(owner.id.length + 1)}/`}${label}${count.n++}`,
        probe, ast: node, module: owner.module, owner, parent,
        captures: enclosing && (free.some((reference) => scopes.some((scope) => scope.has(reference.name))) ||
          node.type === "ArrowFunctionExpression" && usesThis(node, true)),
        opaque: hidden(node)
      }
      this.functions.push(entry)
      this.nested.set(node, entry)
      this.byId.set(entry.id, entry)
      const body = child(node, "body")!
      if (body.type === "BlockStatement") {
        let position = body.start + 1
        for (const item of body["body"] as Array<Ast>) {
          if (typeof item["directive"] !== "string") break
          position = item.end
        }
        inserts.push([position, position === body.start + 1 ? `__probe(${probe});` : `;__probe(${probe});`])
      } else {
        // `acorn` leaves the parentheses of `() => ({})` out of the body, so wrap from the arrow.
        const after = (node["params"] as Array<Ast>).at(-1)?.end ?? node.start
        const position = arrowEnd(code, after, body.start)
        inserts.push([position, `(__probe(${probe}),`], [node.end, ")"])
      }
      const inner = { n: 0 }
      for (const next of children(node)) visit(next, entry, [...scopes, own], "", inner)
    }
    visit(root, undefined, [], "", { n: 0 })
  }

  lookup(url: string, specifier: string): string | undefined {
    return this.resolutions.get(url)?.get(specifier)
  }

  /** Follows a name to the declarations it can mean, or to a package identity. */
  private resolve(module: ModuleNode, reference: Reference): Array<Declaration | string> {
    const own = module.declarations.get(reference.name)
    if (own !== undefined) return [own]
    const link = module.imports.get(reference.name)
    if (link === undefined) return []
    const member = link.name === "*" ? reference.member ?? "*" : link.name
    return this.exported(this.target(module, link.module), member, new Set())
  }

  private target(module: ModuleNode, specifier: string): ModuleNode | string {
    const url = this.lookup(module.url, specifier)
    if (url === undefined) return `missing:${specifier}`
    if (!url.startsWith("file:")) return `builtin:${url}`
    if (url.startsWith(library)) return "library:code-trace@1"
    return this.modules.get(url) ?? `package:${this.packageIdentity(specifier, url)}`
  }

  private exported(module: ModuleNode | string, name: string, seen: Set<string>): Array<Declaration | string> {
    if (typeof module === "string") return [module]
    if (!module.parsed) return [`file:${module.path}@${module.digest}`]
    if (seen.has(`${module.url}#${name}`)) return []
    seen.add(`${module.url}#${name}`)
    if (name === "*") {
      const names = [...module.exports.keys()]
      return [
        ...names.flatMap((item) => this.exported(module, item, seen)),
        ...module.stars.flatMap((from) => this.exported(this.target(module, from), "*", seen))
      ]
    }
    const direct = module.exports.get(name)
    if (typeof direct === "string") return this.resolve(module, { name: direct, member: undefined })
    if (direct !== undefined) return this.exported(this.target(module, direct.module), direct.name, seen)
    return module.stars.flatMap((from) => this.exported(this.target(module, from), name, seen))
  }

  /** Name and version of a package and of everything it depends on. */
  private packageIdentity(specifier: string, url: string): string {
    const known = this.packages.get(url)
    if (known !== undefined) return known
    const found = new Map<string, string>()
    const visit = (file: string | undefined, name: string): void => {
      if (file === undefined) return
      if (found.has(file)) return
      const manifest = JSON.parse(readFileSync(file, "utf8")) as { name?: string; version?: string; dependencies?: Record<string, string>; peerDependencies?: Record<string, string> }
      found.set(file, `${manifest.name ?? name}@${manifest.version}`)
      for (const next of Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies })) {
        try { visit(findPackageJSON(next, file), next) } catch { found.set(`${file}:${next}`, `absent:${next}`) }
      }
    }
    visit(findPackageJSON(".", url), specifier)
    const identities = [...found.values()]
    const identity = `${identities[0]}+${sha([...new Set(identities)].sort().join("\n"))}`
    this.packages.set(url, identity)
    return identity
  }

  private identity(target: Declaration | string): string {
    return typeof target === "string" ? target : target.id
  }

  targets(module: ModuleNode, ast: Ast, bodies: boolean): Array<Declaration | string> {
    const found = new Map<string, Declaration | string>()
    for (const reference of references(ast, bodies)) {
      for (const target of this.resolve(module, reference)) found.set(this.identity(target), target)
    }
    return [...found.values()]
  }

  /** A declaration or function without the bodies of the functions inside it, and what its names mean. */
  shallow(id: string): string | undefined {
    const node = this.byId.get(id)
    if (node === undefined) return undefined
    const key = `shallow:${id}`
    const known = this.hashes.get(key)
    if (known !== undefined) return known
    // A function declaration is its own top node, so wrap it to leave out its body.
    const ast: Ast = "probe" in node || !isFunction(node.ast) ? node.ast : { type: "Wrap", start: 0, end: 0, value: node.ast }
    const links = this.targets(node.module, ast, false).map((target) => this.identity(target)).sort()
    const hash = sha(print(ast, false) + links.join("\n"))
    this.hashes.set(key, hash)
    return hash
  }

  shallowTargets(node: FunctionNode | Declaration): Array<Declaration | string> {
    const ast: Ast = "probe" in node || !isFunction(node.ast) ? node.ast : { type: "Wrap", start: 0, end: 0, value: node.ast }
    return this.targets(node.module, ast, false)
  }

  /** A declaration and everything it can reach, bodies included. */
  deep(id: string): string | undefined {
    const start = this.byId.get(id)
    if (start === undefined) return undefined
    const key = `deep:${id}`
    const known = this.hashes.get(key)
    if (known !== undefined) return known
    const seen = new Map<string, string>()
    const queue: Array<Declaration | string | FunctionNode> = [start]
    while (queue.length > 0) {
      const node = queue.pop()!
      if (typeof node === "string") {
        seen.set(node, node)
        continue
      }
      if (seen.has(node.id)) continue
      const targets = this.targets(node.module, node.ast, true)
      seen.set(node.id, sha(print(node.ast, true) + targets.map((target) => this.identity(target)).sort().join("\n")))
      queue.push(...targets)
    }
    const hash = sha([...seen].map(([name, value]) => `${name}=${value}`).sort().join("\n"))
    this.hashes.set(key, hash)
    return hash
  }

  /** Every loaded project module and every package it names: the coarse, always safe identity. */
  closure(): string {
    const known = this.hashes.get("closure")
    if (known !== undefined) return known
    const queue = [...this.modules.values()]
    const seen = new Set<string>()
    const lines: Array<string> = []
    while (queue.length > 0) {
      const module = queue.pop()!
      if (seen.has(module.url)) continue
      seen.add(module.url)
      lines.push(`${module.path}=${module.digest}`)
      for (const specifier of module.specifiers) {
        const target = this.target(module, specifier)
        if (typeof target === "string") lines.push(target)
        else queue.push(target)
      }
    }
    const hash = sha([...new Set(lines)].sort().join("\n"))
    this.hashes.set("closure", hash)
    return hash
  }

  /** The expressions this one node changes in place, or lets a project function change. */
  private writtenBy(node: Ast, module: ModuleNode, scopes: Scopes, following: ReadonlySet<string> = new Set()): Array<Ast> {
    if (node.type === "AssignmentExpression") {
      const left = child(node, "left")!
      return left.type === "MemberExpression" ? [left] : patternNames(left).map((name) => ({ type: "Identifier", start: 0, end: 0, name }))
    }
    if (node.type === "UpdateExpression" || node.type === "UnaryExpression" && node["operator"] === "delete") return [child(node, "argument")!]
    if (node.type !== "CallExpression") return []
    const written: Array<Ast> = []
    const callee = child(node, "callee")!
    const args = node["arguments"] as Array<Ast>
    const method = callee.type === "MemberExpression" ? nameOf(child(callee, "property")) ?? "" : ""
    if (mutating.test(method)) written.push(callee)
    if (/^(Object|Reflect)$/.test(rootName(callee) ?? "") && /^(assign|define|set)/.test(method) && args[0] !== undefined) written.push(args[0])
    if (callee.type === "Identifier" && !isLocal(callee["name"] as string, scopes)) {
      for (const target of this.resolve(module, { name: callee["name"] as string, member: undefined })) {
        if (typeof target === "string") continue
        args.forEach((item, position) => {
          if (item.type === "Identifier" && this.changesParameter(target, position, following)) written.push(item)
        })
      }
    }
    return written
  }

  /** Whether a project function changes the value it is given at `position`. Unknown functions are taken to. */
  private changesParameter(callee: Declaration, position: number, following: ReadonlySet<string>): boolean {
    const key = `${callee.id}:${position}`
    if (following.has(key)) return false
    const init = child(callee.ast, "init")
    const work = isFunction(callee.ast) ? callee.ast : init !== undefined && isFunction(init) ? init : undefined
    if (work === undefined) return callee.ast.type !== "ClassDeclaration"
    const parameters = work["params"] as Array<Ast>
    if (parameters.slice(0, position + 1).some((parameter) => parameter.type === "RestElement")) return true
    const parameter = parameters[position]
    const name = nameOf(parameter?.type === "AssignmentPattern" ? child(parameter, "left") : parameter)
    if (name === undefined) return false
    const next = new Set([...following, key])
    const changes = (node: Ast, outer: Scopes): boolean => {
      const scopes = enter(node, outer)
      return this.writtenBy(node, callee.module, scopes, next).some((target) => rootName(target) === name) ||
        children(node).some((inner) => changes(inner, scopes))
    }
    return changes(work, [])
  }

  /** Finds every write to state that outlives the function making it. Writes through an alias are not found. */
  private findWrites(): Map<string, Writers> {
    const writes = new Map<string, Writers>()
    const visit = (node: Ast, statement: Declaration, outer: Scopes, inside: FunctionNode | undefined): void => {
      const scopes = enter(node, outer)
      const written = this.isActionSite(statement) && inside === undefined ? [] : this.writtenBy(node, statement.module, scopes)
      for (const target of written) {
        const name = rootName(target)
        if (name === undefined || isLocal(name, scopes)) continue
        const known = this.resolve(statement.module, { name, member: undefined })
        for (const id of known.length === 0 ? [shared] : known.map((item) => this.identity(item))) {
          let writers = writes.get(id)
          if (writers === undefined) writes.set(id, writers = { functions: new Set(), statements: new Set() })
          if (inside === undefined) writers.statements.add(statement)
          else writers.functions.add(inside)
        }
      }
      for (const next of children(node)) visit(next, statement, scopes, this.nested.get(next) ?? inside)
    }
    for (const module of this.modules.values()) for (const item of module.all) visit(item.ast, item, [], this.nested.get(item.ast))
    return writes
  }

  private writersOf(id: string): Writers | undefined {
    this.writes ??= this.findWrites()
    return this.writes.get(id)
  }

  /** The functions that write this state and have already run. */
  dirtied(id: string, ran: ReadonlySet<number>): Array<FunctionNode> {
    return [...this.writersOf(id)?.functions ?? []].filter((node) => ran.has(node.probe))
  }

  /** Everything that has written this state so far, bodies included. */
  written(id: string, ran: ReadonlySet<number>): string {
    const nodes = [...this.writersOf(id)?.statements ?? [], ...this.dirtied(id, ran)].filter((node) => node.id !== id)
    return sha(nodes.map((node) => `${node.id}=${this.deep(node.id)}`).sort().join("\n"))
  }

  /** `const step = trace.action(name, options, handler)`, with a handler this index can name. */
  isActionSite(declaration: Declaration): boolean {
    const call = child(declaration.ast, "init")
    if (call?.type !== "CallExpression" || nameOf(child(child(call, "callee")!, "property")) !== "action") return false
    const handler = (call["arguments"] as Array<Ast>).at(-1)
    if (handler === undefined) return false
    if (isFunction(handler)) return true
    if (handler.type !== "Identifier") return false
    const found = this.resolve(declaration.module, { name: handler["name"] as string, member: undefined })
    return found.length === 1 && typeof found[0] !== "string" && found[0]!.isFunction
  }

  at(url: string, line: number): Array<Declaration> {
    return this.modules.get(url)?.all.filter((item) => item.line <= line && line <= item.endLine) ?? []
  }

  mentions(declaration: Declaration, text: string): boolean {
    return print(declaration.ast, true).includes(JSON.stringify(text))
  }
}
