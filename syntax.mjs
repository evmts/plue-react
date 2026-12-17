// Syntax facts for one module: the imports, globs, file URLs and path strings
// it names, and whether it can read files that the import graph cannot see.
// Paths stay as written so the caller resolves them against the checkout.
import { createRequire } from "node:module"
import { declarations } from "./symbols.mjs"

const require = createRequire(import.meta.url)
const fsModule = /^(?:node:)?fs(?:\/promises)?$/
// A value import of these reads files or starts processes without an import edge.
const hostModule = /^(?:(?:node:)?(?:child_process|cluster|module|repl|sqlite|wasi|worker_threads)|vite|vite-plus|vitest\/node|rolldown|rollup|esbuild|execa|tinyexec|cross-spawn|fs-extra|graceful-fs|glob|globby|fast-glob|tinyglobby|chokidar|dotenv|jiti)$/
const platform = /^@effect\/platform-(?:node|node-shared|bun)(?:\/(\w+))?/
const platformHost = /^(?:Node|Bun)(?:FileSystem|Services|Context|ChildProcessSpawner|CommandExecutor|KeyValueStore|Worker|WorkerRunner|Terminal|Stdio)$/
// These fs calls create or remove files. They cannot observe a tracked input.
const writes = /^(?:mkdir|mkdtemp|writeFile|appendFile|rm|rmdir|unlink|chmod|chown|utimes|symlink|truncate|createWriteStream)(?:Sync)?$/
const scheme = /^[a-z][a-z\d+.-]*:/i
// A string such as "fixtures/de.json" that a helper could open as a file.
const pathLike = /^(?:(?:\.\.?\/)+|[\w@+-][\w@.+-]*\/)(?:[\w@.+-]+\/)*[\w@.+-]+\.[A-Za-z\d]+$/
const externalGlob = text => /^(?:\.\.\/)+node_modules\/[^.]/.test(text) && !text.split("node_modules/")[1].includes("..")

function hostImport(spec, names) {
  if (hostModule.test(spec)) return true
  const sub = platform.exec(spec)
  return Boolean(sub) && (sub[1] ? platformHost.test(sub[1]) : !names || names.some(n => platformHost.test(n)))
}

// With `symbols` the result keeps the rules reviewed for the declaration graph
// of Effect, which has no glob or file URL edges: those stay open there.
export function syntax(path, text, symbols = false) {
  const ts = require("typescript")
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, false)
  const edges = []
  const dynamic = []
  const globs = []
  const refs = []
  const hints = new Set()
  let cause = file.parseDiagnostics.length > 0 ? "does not parse" : undefined
  const open = why => { cause ??= why }
  const literal = n => n && ts.isStringLiteralLike(n)
  const unwrap = n => {
    while (n && (ts.isAsExpression(n) || ts.isParenthesizedExpression(n))) n = n.expression
    return n
  }
  // Trace where a function came from. Domain objects often have their own
  // readFile method (a virtual disk, editor buffer or injected FileSystem).
  const fs = new Map()
  const assets = new Set()
  for (const n of file.statements) {
    if (!ts.isImportDeclaration(n) || !literal(n.moduleSpecifier)) continue
    const name = n.moduleSpecifier.text
    const clause = n.importClause
    if (name.endsWith("?url") && clause?.name) assets.add(clause.name.text)
    if (!fsModule.test(name) || clause?.isTypeOnly) continue
    if (clause?.name) fs.set(clause.name.text, "")
    const names = clause?.namedBindings
    if (names && ts.isNamespaceImport(names)) fs.set(names.name.text, "")
    if (names && ts.isNamedImports(names)) {
      for (const e of names.elements) if (!e.isTypeOnly) fs.set(e.name.text, (e.propertyName ?? e.name).text)
    }
  }
  const used = new Set()
  const meta = n => ts.isPropertyAccessExpression(n) && ts.isMetaProperty(n.expression) &&
    n.expression.keywordToken === ts.SyntaxKind.ImportKeyword ? n.name.text : undefined
  const chain = n => {
    const names = []
    for (; ts.isPropertyAccessExpression(n); n = n.expression) names.unshift(n.name.text)
    return ts.isIdentifier(n) ? [n, names] : []
  }
  // The first argument of new URL(x, import.meta.url). A literal names one
  // file or directory. A template names everything below its static prefix.
  function located(arg) {
    arg = unwrap(arg)
    if (literal(arg)) {
      const target = arg.text.replace(/[?#].*$/, "")
      if (scheme.test(target)) return target.startsWith("file:") ? undefined : []
      return target && !target.startsWith("/") ? [refs, target] : undefined
    }
    if (!arg || !ts.isTemplateExpression(arg)) return undefined
    const head = arg.head.text
    return head && !head.startsWith("/") && !scheme.test(head) ? [globs, [head, ...arg.templateSpans.map(s => s.literal.text)]] : undefined
  }
  const fileUrl = n => ts.isNewExpression(n) && n.expression.getText(file) === "URL" && n.arguments?.length === 2 && meta(n.arguments[1]) === "url"
  function resolvedPath(arg) {
    arg = unwrap(arg)
    if (arg && ts.isCallExpression(arg) && /(?:^|\.)fileURLToPath$/.test(arg.expression.getText(file))) arg = unwrap(arg.arguments[0])
    return Boolean(arg) && fileUrl(arg) && located(arg.arguments[0]) !== undefined
  }
  const reference = (n, parent) => ts.isShorthandPropertyAssignment(parent) || ts.isExportSpecifier(parent) ||
    parent.name !== n && parent.propertyName !== n

  function visit(n, parent) {
    if (ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) return
    if (ts.isImportDeclaration(n) && literal(n.moduleSpecifier)) {
      const clause = n.importClause
      if (clause?.isTypeOnly) return
      const spec = n.moduleSpecifier.text
      if (!clause) dynamic.push(spec)
      const named = clause?.namedBindings
      const names = !clause?.name && named && ts.isNamedImports(named)
        ? named.elements.filter(e => !e.isTypeOnly).map(e => (e.propertyName ?? e.name).text) : undefined
      if (!names || names.length || !named.elements.length) {
        edges.push([spec, names])
        if (!symbols && hostImport(spec, names)) open("imports " + spec)
      }
      return
    }
    if (ts.isExportDeclaration(n) && literal(n.moduleSpecifier)) {
      if (n.isTypeOnly) return
      // Only prune direct namespace re-exports from the side-effect-free
      // Effect index modules. Export *, aliases and dynamic imports stay broad.
      const name = n.exportClause && ts.isNamespaceExport(n.exportClause) ? n.exportClause.name.text : undefined
      edges.push([n.moduleSpecifier.text, null, name])
      if (!symbols && (hostImport(n.moduleSpecifier.text) || fsModule.test(n.moduleSpecifier.text))) open("re-exports " + n.moduleSpecifier.text)
      return
    }
    if (ts.isCallExpression(n)) {
      const op = n.expression.getText(file)
      const importing = n.expression.kind === ts.SyntaxKind.ImportKeyword
      if (importing || /^(require|require.resolve|vi\.(mock|doMock|importActual))$/.test(op)) {
        const arg = unwrap(n.arguments[0])
        if (literal(arg)) {
          edges.push([arg.text])
          dynamic.push(arg.text)
          if (!symbols && (hostImport(arg.text) || fsModule.test(arg.text))) open("loads " + arg.text + " at run time")
        } else if (arg && ts.isIdentifier(arg) && assets.has(arg.text)) {
          // A ?url import already has an edge.
        } else if (!symbols && !importing && arg && ts.isCallExpression(arg) &&
          arg.expression.kind === ts.SyntaxKind.ImportKeyword && literal(unwrap(arg.arguments[0]))) {
          // vi.mock(import("./x"), factory): the nested import carries the edge.
        } else if (arg && ts.isTemplateExpression(arg)) {
          const last = arg.templateSpans.at(-1).literal.text
          // Non-code changes invalidate the whole Effect suite, so its
          // translation imports need no edge there.
          if (symbols) { if (!last.endsWith(".json")) open("imports a computed path") }
          else if (/^\.\.?\//.test(arg.head.text) && /\.\w+$/.test(last)) globs.push([arg.head.text, ...arg.templateSpans.map(s => s.literal.text)])
          else open("imports a computed path")
        } else open("imports a computed path")
      }
      if (op === "import.meta.glob") {
        const first = n.arguments[0]
        const list = literal(first) ? [first] : first && ts.isArrayLiteralExpression(first) && first.elements.every(literal) ? first.elements : undefined
        if (symbols ? !(literal(first) && externalGlob(first.text)) : !list) open("globs a computed pattern")
        else if (!symbols) for (const { text: pattern } of list) {
          // Exclusions only narrow a glob. Dependency examples are not workspace inputs.
          if (pattern.startsWith("!") || externalGlob(pattern)) continue
          if (/^(?:\.\.?)?\//.test(pattern)) globs.push(pattern)
          else open("globs " + pattern + ", which is not a relative path")
        }
      }
      // Vitest reads a file snapshot for the test, relative to the test file.
      if (!symbols && ts.isPropertyAccessExpression(n.expression) && n.expression.name.text === "toMatchFileSnapshot") {
        const arg = unwrap(n.arguments[0])
        if (literal(arg) && arg.text && !arg.text.startsWith("/")) refs.push(arg.text)
        else open("compares a snapshot file at a computed path")
      }
      if (meta(n.expression) === "resolve" && !symbols) {
        used.add(n.expression)
        const arg = unwrap(n.arguments[0])
        if (literal(arg)) edges.push([arg.text])
        else open("resolves a computed path")
      }
      const [root, names = []] = chain(n.expression)
      if (root && fs.has(root.text)) {
        const bound = fs.get(root.text)
        const method = names.length ? names.at(-1) : bound
        if (symbols) {
          if (/^readFile(Sync)?$/.test(method) && (!names.length || !bound)) open("reads files through node:fs")
        } else {
          used.add(root)
          if (!writes.test(method) && !resolvedPath(n.arguments[0])) open("reads a path the graph cannot resolve through node:fs " + method)
        }
      }
    }
    if (!symbols) {
      // import fs = require("node:fs") loads a module without a call.
      if (ts.isImportEqualsDeclaration(n) && !n.isTypeOnly && ts.isExternalModuleReference(n.moduleReference) && literal(n.moduleReference.expression)) {
        const spec = n.moduleReference.expression.text
        edges.push([spec])
        if (hostImport(spec) || fsModule.test(spec)) open("loads " + spec + " at run time")
      }
      if (ts.isMetaProperty(n) && !(ts.isPropertyAccessExpression(parent) && parent.expression === n)) open("passes import.meta to code the graph cannot follow")
      if (literal(n) && pathLike.test(n.text)) hints.add(n.text)
      if (fileUrl(n)) {
        used.add(n.arguments[1])
        const target = located(n.arguments[0])
        if (!target) open("builds a file URL from a computed path")
        else if (target.length) target[0].push(target[1])
      }
      const property = meta(n)
      if (property === "url" && !used.has(n)) open("uses import.meta.url outside new URL(path, import.meta.url)")
      if (property === "dirname" || property === "filename" || property === "resolve" && !used.has(n)) open("uses import.meta." + property)
      if (ts.isPropertyAccessExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "process" &&
        /^(?:cwd|chdir|binding|dlopen|getBuiltinModule)$/.test(n.name.text)) open("uses process." + n.name.text)
      if (ts.isIdentifier(n) && reference(n, parent)) {
        if (n.text === "__dirname" || n.text === "__filename") open("uses " + n.text)
        else if (fs.has(n.text) && !used.has(n)) open("passes node:fs to code the graph cannot follow")
      }
    }
    ts.forEachChild(n, child => visit(child, n))
  }
  visit(file, file)
  return symbols
    ? { edges, open: Boolean(cause), dynamic, symbols: declarations(ts, file) }
    : { edges, open: Boolean(cause), cause, globs, refs, hints: [...hints] }
}
