/**
 * One module's syntax: what it imports, what it binds at top level, and where it stops parsing.
 */
import { parse as parseSource } from "@babel/parser"
import * as path from "node:path"

/** A Babel node, read structurally. */
// The evaluator inspects many node shapes; it checks `type` before every use.
export type Node = { readonly type: string; readonly loc?: { readonly start: Position } | null; readonly [key: string]: any }
interface Position {
  readonly line: number
  readonly column: number
}

export interface Problem {
  readonly file: string
  readonly line?: number | undefined
  readonly column?: number | undefined
  readonly message: string
}

export type Binding =
  | { readonly kind: "value"; readonly node: Node }
  | { readonly kind: "class"; readonly node: Node }
  /** `imported` is `*` for a namespace import. */
  | { readonly kind: "import"; readonly from: string; readonly imported: string }

export interface Module {
  readonly file: string
  /** Relative specifiers this module can load, static and literal dynamic, and the line that names each. */
  readonly relative: ReadonlyMap<string, number>
  readonly bindings: ReadonlyMap<string, Binding>
  readonly exports: ReadonlyMap<string, Binding>
  readonly starFrom: ReadonlyArray<string>
  readonly default: Node | undefined
}

export type Analysis = { readonly module: Module } | { readonly problem: Problem }

export const isRelative = (specifier: string): boolean => specifier.startsWith("./") || specifier.startsWith("../")

const erased = (node: Node): boolean => node.importKind === "type" || node.exportKind === "type"

const nameOf = (node: Node): string => node.type === "StringLiteral" ? node.value : node.name

/** Every literal `import("./x")` under a node. */
const dynamicImports = (root: Node, link: (source: Node) => void): void => {
  const pending: Array<unknown> = [root]
  while (pending.length > 0) {
    const value = pending.pop()
    if (Array.isArray(value)) {
      for (const child of value) pending.push(child)
    } else if (value !== null && typeof value === "object" && "type" in value) {
      const node = value as Node
      const source = node.type === "ImportExpression"
        ? node.source
        : node.type === "CallExpression" && node.callee.type === "Import"
        ? node.arguments[0]
        : undefined
      if (source?.type === "StringLiteral") link(source)
      for (const key in node) if (key !== "loc" && key !== "errors" && key !== "comments") pending.push(node[key])
    }
  }
}

export const analyze = (file: string, bytes: Uint8Array): Analysis => {
  if (path.extname(file) === ".json") return { module: leaf(file) }
  if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
    return { problem: { file, line: 1, column: 1, message: "The file is UTF-16. Save it as UTF-8." } }
  }
  // VibeLang has its own compiler; this reader only versions the file.
  if (path.extname(file) === ".vibe") return { module: leaf(file) }
  const source = new TextDecoder().decode(bytes)
  let program: Node
  try {
    program = parseSource(source, {
      sourceType: "module",
      plugins: /\.[cm]?js$/.test(file) ? [] : ["typescript"]
    }).program as unknown as Node
  } catch (error) {
    const failure = error as { message: string; loc?: Position }
    return {
      problem: {
        file,
        line: failure.loc?.line,
        column: failure.loc === undefined ? undefined : failure.loc.column + 1,
        message: failure.message.replace(/\s*\(\d+:\d+\)$/, "")
      }
    }
  }
  const relative = new Map<string, number>()
  const bindings = new Map<string, Binding>()
  const exported = new Map<string, Binding>()
  const starFrom: Array<string> = []
  let defaultExport: Node | undefined
  const link = (source: Node) => {
    if (isRelative(source.value) && !relative.has(source.value)) relative.set(source.value, source.loc?.start.line ?? 1)
  }
  const declare = (node: Node, isExported: boolean) => {
    const bind = (name: string, binding: Binding) => {
      bindings.set(name, binding)
      if (isExported) exported.set(name, binding)
    }
    if (node.type === "VariableDeclaration" && node.kind === "const") {
      for (const item of node.declarations) {
        if (item.id.type === "Identifier" && item.init) bind(item.id.name, { kind: "value", node: item.init })
      }
    } else if (node.type === "ClassDeclaration" && node.id) bind(node.id.name, { kind: "class", node })
    else if (node.type === "FunctionDeclaration" && node.id) bind(node.id.name, { kind: "value", node })
  }
  for (const statement of program.body as ReadonlyArray<Node>) {
    switch (statement.type) {
      case "ImportDeclaration": {
        if (erased(statement)) break
        const from = statement.source.value
        const live = statement.specifiers.filter((item: Node) => !erased(item))
        if (statement.specifiers.length === 0 || live.length > 0) link(statement.source)
        for (const item of live) {
          bindings.set(item.local.name, {
            kind: "import",
            from,
            imported: item.type === "ImportNamespaceSpecifier"
              ? "*"
              : item.type === "ImportDefaultSpecifier"
              ? "default"
              : nameOf(item.imported)
          })
        }
        break
      }
      case "ExportAllDeclaration":
        if (erased(statement)) break
        link(statement.source)
        starFrom.push(statement.source.value)
        break
      case "ExportNamedDeclaration":
        if (erased(statement)) break
        if (statement.source) link(statement.source)
        if (statement.declaration) declare(statement.declaration, true)
        for (const item of statement.specifiers) {
          if (erased(item)) continue
          const name = nameOf(item.exported)
          if (item.type === "ExportNamespaceSpecifier") {
            exported.set(name, { kind: "import", from: statement.source.value, imported: "*" })
          } else if (statement.source) {
            exported.set(name, { kind: "import", from: statement.source.value, imported: nameOf(item.local) })
          } else if (name === "default") defaultExport = item.local
          else exported.set(name, { kind: "value", node: item.local })
        }
        break
      case "ExportDefaultDeclaration":
        defaultExport = statement.declaration
        break
      default:
        declare(statement, false)
    }
  }
  if (source.includes("import(")) dynamicImports(program, link)
  return {
    module: { file, relative, bindings, exports: exported, starFrom, default: defaultExport }
  }
}

const leaf = (file: string): Module => ({
  file,
  relative: new Map(),
  bindings: new Map(),
  exports: new Map(),
  starFrom: [],
  default: undefined
})
