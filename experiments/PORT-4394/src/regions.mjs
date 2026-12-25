// Split one module into the pieces that can run, or be observed, separately.
//
//   residual    everything that runs when the module loads and is not inert
//   decl        a top-level binding whose creation has no effect: an import,
//               a function, a class or a constant built from literals
//   region      the body of one function, wherever it is nested
//
// Every piece has a hash of its syntax tree without types, comments or layout,
// and the free names it mentions. A name that cannot be classified makes the
// piece larger, never smaller.
import { createHash } from "node:crypto"

export const digest = text => createHash("sha256").update(text).digest("hex").slice(0, 32)

// The binding a recorded reference starts from: "A.b()" and "A!" both use A.
export const baseName = ref => ref.replace(/[!~]$|\(\)$/, "").split(".")[0]

// Reading one of these cannot observe the clock, the host or a random source.
const pureGlobals = new Set(("Array BigInt Boolean Error Infinity JSON Map Math NaN Number Object RangeError RegExp Set String " +
  "SyntaxError TypeError URIError decodeURIComponent encodeURIComponent isFinite isNaN parseFloat parseInt undefined").split(" "))
const impureMembers = new Set(["random", "constructor", "__proto__", "prototype", "setPrototypeOf", "defineProperty",
  "defineProperties", "stack", "captureStackTrace", "stackTraceLimit", "prepareStackTrace", "raw"])

export function analyzer(ts) {
  const K = ts.SyntaxKind
  const isFunction = n => (ts.isFunctionDeclaration(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isMethodDeclaration(n) ||
    ts.isGetAccessorDeclaration(n) || ts.isSetAccessorDeclaration(n) || ts.isConstructorDeclaration(n)) && n.body
  const isType = n => (ts.isTypeNode(n) && !ts.isExpressionWithTypeArguments(n)) || ts.isTypeParameterDeclaration(n) ||
    ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isJSDoc?.(n)
  const erased = n => ts.isAsExpression(n) || ts.isSatisfiesExpression(n) || ts.isNonNullExpression(n) || ts.isTypeAssertionExpression(n)
  const has = (n, kind) => Boolean(n.modifiers?.some(m => m.kind === kind))
  const ambient = n => has(n, K.DeclareKeyword) || ts.isFunctionDeclaration(n) && !n.body || isType(n)

  function names(binding, out) {
    if (!binding) return out
    if (ts.isIdentifier(binding)) out.add(binding.text)
    else for (const e of binding.elements) if (!ts.isOmittedExpression(e)) names(e.name, out)
    return out
  }
  // `var` and body-level declarations of one function, without its nested functions.
  function hoisted(body, out) {
    const visit = n => {
      if (ts.isVariableDeclarationList(n) && !(n.flags & ts.NodeFlags.BlockScoped)) for (const d of n.declarations) names(d.name, out)
      if (isFunction(n) || ts.isClassLike(n)) return
      ts.forEachChild(n, visit)
    }
    ts.forEachChild(body, visit)
    return out
  }
  function lexical(statements, out) {
    for (const s of statements) {
      if (ts.isVariableStatement(s)) for (const d of s.declarationList.declarations) names(d.name, out)
      else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) out.add(s.name.text)
    }
    return out
  }
  function scopeOf(n) {
    if (isFunction(n)) {
      const out = new Set()
      for (const p of n.parameters) names(p.name, out)
      if (ts.isFunctionExpression(n) && n.name) out.add(n.name.text)
      if (ts.isBlock(n.body)) { hoisted(n.body, out); lexical(n.body.statements, out) }
      return out
    }
    if (ts.isBlock(n)) return lexical(n.statements, new Set())
    if (ts.isCaseBlock(n)) return lexical(n.clauses.flatMap(c => [...c.statements]), new Set())
    if (ts.isForStatement(n) || ts.isForInStatement(n) || ts.isForOfStatement(n)) {
      const init = n.initializer
      return init && ts.isVariableDeclarationList(init) ? init.declarations.reduce((s, d) => names(d.name, s), new Set()) : undefined
    }
    if (ts.isCatchClause(n)) return n.variableDeclaration ? names(n.variableDeclaration.name, new Set()) : undefined
    if (ts.isClassExpression(n) && n.name) return new Set([n.name.text])
    return undefined
  }

  // Evaluating an inert expression runs no unknown code. Its value may still
  // depend on other declarations, which its free names record.
  function inert(n) {
    if (!n) return true
    if (erased(n) || ts.isParenthesizedExpression(n)) return inert(n.expression)
    if (ts.isLiteralExpression(n) || ts.isFunctionExpression(n) || ts.isArrowFunction(n) || ts.isIdentifier(n) || ts.isOmittedExpression(n)) return true
    if ([K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(n.kind)) return true
    if (ts.isPrefixUnaryExpression(n)) return ts.isNumericLiteral(n.operand) || ts.isBigIntLiteral(n.operand)
    if (ts.isTemplateExpression(n)) return n.templateSpans.every(s => ts.isLiteralExpression(s.expression))
    if (ts.isArrayLiteralExpression(n)) return n.elements.every(e => !ts.isSpreadElement(e) && inert(e))
    if (ts.isObjectLiteralExpression(n)) return n.properties.every(p => {
      if (ts.isSpreadAssignment(p) || p.name && ts.isComputedPropertyName(p.name)) return false
      return !ts.isPropertyAssignment(p) || inert(p.initializer)
    })
    if (ts.isNewExpression(n)) return ts.isIdentifier(n.expression) && /^(?:Set|Map)$/.test(n.expression.text) &&
      (n.arguments ?? []).every(a => ts.isArrayLiteralExpression(a) && inert(a))
    if (ts.isCallExpression(n)) return n.expression.getText() === "Object.freeze" && n.arguments.length === 1 && inert(n.arguments[0]) &&
      !ts.isIdentifier(n.arguments[0])
    return false
  }
  const inertClass = n => !n.heritageClauses?.some(h => h.token === K.ExtendsKeyword) && !ts.getDecorators?.(n)?.length && n.members.every(m =>
    !ts.isClassStaticBlockDeclaration(m) && !(m.name && ts.isComputedPropertyName(m.name)) && !ts.getDecorators?.(m)?.length &&
    !(ts.isPropertyDeclaration(m) && has(m, K.StaticKeyword) && !inert(m.initializer)))

  return function analyze(path, text) {
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    if (file.parseDiagnostics.length) return { opaque: "does not parse" }
    const line = pos => file.getLineAndCharacterOfPosition(pos).line + 1
    const regions = []
    const decls = Object.create(null)
    const exports = Object.create(null)
    const stars = []
    const specs = []
    const globs = []
    const spec = s => { if (!specs.includes(s)) specs.push(s) }
    const literal = n => n && ts.isStringLiteralLike(n)

    // Hash a node into `piece`, opening a new region at each function body.
    function piece(key, owner) {
      const out = { key, owner, hash: undefined, refs: new Set(), parts: [], next: 0 }
      out.end = () => { out.hash = digest(out.parts.join("\u0001")); out.refs = [...out.refs].sort(); delete out.parts; delete out.next; delete out.end; return out }
      return out
    }
    function reference(n, into, scopes) {
      if (scopes.some(s => s.has(n.text))) return
      let top = n
      let name = n.text
      let p = n.parent
      while (p && (erased(p) || ts.isParenthesizedExpression(p))) { top = p; p = p.parent }
      if (p && ts.isPropertyAccessExpression(p) && p.expression === top) {
        name += "." + p.name.text
        top = p
        p = p.parent
      }
      if (p && ts.isCallExpression(p) && p.expression === top) name += "()"
      into.refs.add(name)
      const use = usage(n)
      if (use) into.refs.add(n.text + use)
    }
    // How a value held by a constant is used: "" only reads it, "~" may hand
    // out something inside it, "!" may change it or let it escape.
    function usage(n) {
      let cur = n
      let depth = 0
      let member
      for (;;) {
        const p = cur.parent
        if (erased(p) || ts.isParenthesizedExpression(p)) { cur = p; continue }
        if ((ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p)) && p.expression === cur) {
          member = ts.isPropertyAccessExpression(p) ? p.name.text : undefined
          cur = p
          depth++
          continue
        }
        if (ts.isBinaryExpression(p)) {
          const op = p.operatorToken.kind
          if (p.left === cur && op >= K.FirstAssignment && op <= K.LastAssignment) return "!"
          if ([K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.EqualsEqualsToken, K.ExclamationEqualsToken, K.InKeyword].includes(op)) return ""
          return depth ? "~" : "!"
        }
        if (ts.isPrefixUnaryExpression(p) && p.operator === K.ExclamationToken || ts.isTypeOfExpression(p)) return ""
        if (ts.isPrefixUnaryExpression(p) || ts.isPostfixUnaryExpression(p) || ts.isDeleteExpression(p)) return depth ? "!" : ""
        if (ts.isCallExpression(p) && p.expression === cur && depth) {
          if (/^(?:push|pop|shift|unshift|splice|sort|reverse|fill|copyWithin|set|add|delete|clear|call|apply|bind)$/.test(member ?? "call")) return "!"
          if (p.arguments.some(a => !(ts.isArrowFunction(a) || ts.isFunctionExpression(a)) ? ts.isIdentifier(a) && depth === 1 && /Each|^map$|^filter$|^some$|^every$|^find|^reduce|^flatMap$/.test(member) : a.parameters.length > 2)) return "!"
          return /^(?:has|includes|indexOf|lastIndexOf|join|test|exec|startsWith|endsWith|toString)$/.test(member) ? "" : "~"
        }
        if (ts.isCallExpression(p) && p.expression === cur) return ""
        if (depth) return "~"
        if (ts.isSpreadElement(p) || ts.isSpreadAssignment(p) || ts.isForOfStatement(p) && p.expression === cur || ts.isForInStatement(p) && p.expression === cur) return "~"
        if (ts.isCallExpression(p) && p.arguments[0] === cur && /^(?:Object\.(?:keys|entries|values|hasOwn|isFrozen)|Array\.(?:from|isArray)|JSON\.stringify)$/.test(p.expression.getText(file))) return "~"
        if (ts.isNewExpression(p) && ts.isIdentifier(p.expression) && /^(?:Set|Map)$/.test(p.expression.text)) return "~"
        if (ts.isIfStatement(p) || ts.isConditionalExpression(p) && p.condition === cur) return ""
        return "!"
      }
    }
    const isReference = n => {
      const p = n.parent
      if (ts.isPropertyAccessExpression(p) && p.name === n || ts.isQualifiedName(p) || ts.isMetaProperty(p)) return false
      if (ts.isBindingElement(p)) return p.initializer === n
      if (ts.isShorthandPropertyAssignment(p) || ts.isExportSpecifier(p)) return true
      if (ts.isLabeledStatement(p) || ts.isBreakOrContinueStatement(p) || ts.isJsxAttribute(p)) return false
      return p.name !== n
    }
    function hash(n, into, scopes) {
      if (isType(n) || ts.isFunctionDeclaration(n) && !n.body) return
      if (erased(n)) return hash(n.expression, into, scopes)
      // `(a as T)` is `a`. Other parentheses stay: they can end an optional chain.
      if (ts.isParenthesizedExpression(n) && erased(n.expression) && ts.isIdentifier(n.expression.expression)) return hash(n.expression, into, scopes)
      if (n.kind === K.SemicolonToken) return
      if (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) { into.parts.push(n.kind + JSON.stringify(n.text)); return }
      if (ts.isIdentifier(n) && n.parent && isReference(n)) reference(n, into, scopes)
      if (ts.isCallExpression(n) && n.expression.kind === K.ImportKeyword) {
        const arg = n.arguments[0]
        if (literal(arg)) { spec(arg.text); into.refs.add("import " + arg.text) }
        else {
          into.refs.add("import *")
          // Vite expands a relative template to every file it can name.
          if (arg && ts.isTemplateExpression(arg)) globs.push(arg.head.text + arg.templateSpans.map(s => "*" + s.literal.text).join(""))
        }
      }
      if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.expression.text === "require") into.refs.add("import *")
      if (ts.isCallExpression(n) && /^import\.meta\.glob/.test(n.expression.getText(file))) {
        into.refs.add("import *")
        const arg = n.arguments[0]
        const list = literal(arg) ? [arg] : arg && ts.isArrayLiteralExpression(arg) && arg.elements.every(literal) ? arg.elements : undefined
        if (list) globs.push(...list.map(e => e.text))
        else globs.push(undefined)
      }
      const scope = scopeOf(n)
      const inner = scope ? [...scopes, scope] : scopes
      const children = n.getChildren(file)
      if (n.kind === K.SyntaxList && !children.length) { into.parts.push("()"); return }
      if (!children.length) { into.parts.push(n.kind + ":" + n.getText(file)); return }
      into.parts.push("(" + n.kind)
      const operator = ts.isBinaryExpression(n) || ts.isJsxOpeningLikeElement(n) || ts.isJsxClosingElement(n)
      children.forEach((c, i) => {
        if (c.kind === K.CommaToken && !operator) return
        if (c.kind === K.ColonToken && children[i + 1] && isType(children[i + 1])) return
        if ((c.kind === K.LessThanToken || c.kind === K.GreaterThanToken) && !operator) return
        if (c.kind === K.QuestionToken && (ts.isParameter(n) || ts.isPropertyDeclaration(n))) return
        if (isFunction(n) && c === n.body) {
          const id = into.next++
          into.parts.push("#" + id)
          body(n, into.key + "/" + id, into.owner, inner)
        } else if (!isType(c)) hash(c, into, inner)
      })
      into.parts.push(")")
    }
    const label = n => {
      if (n.name) return n.name.getText(file)
      if (ts.isConstructorDeclaration(n)) return "constructor"
      const p = n.parent
      return p && (ts.isVariableDeclaration(p) || ts.isPropertyAssignment(p) || ts.isPropertyDeclaration(p)) ? p.name.getText(file) : "function"
    }
    function body(n, key, owner, scopes) {
      const block = ts.isBlock(n.body)
      const at = regions.length
      const out = piece(key, owner)
      regions.push(out)
      let start = n.body.getStart(file)
      if (block) {
        start++
        for (const s of n.body.statements) {
          if (!ts.isExpressionStatement(s) || !ts.isStringLiteral(s.expression)) break
          start = s.end
        }
      }
      Object.assign(out, { index: at + 1, name: label(n), block, start, end2: block ? n.body.end - 1 : n.body.end,
        lines: [line(n.getStart(file)), line(n.end)] })
      hash(n.body, out, scopes)
      const { end2 } = out
      out.end()
      out.stop = end2
      delete out.end2
    }

    const residual = piece("", null)
    const order = []
    const seen = new Set()
    function declare(name, kind, nodes, extra = {}) {
      if (seen.has(name)) return false
      seen.add(name)
      const out = piece(name, name)
      for (const n of nodes) hash(n, out, [])
      out.end()
      delete out.owner
      delete out.key
      decls[name] = { kind, ...out, ...extra }
      return true
    }
    let coarse
    for (const s of file.statements) {
      if (ambient(s)) continue
      if (ts.isImportDeclaration(s) && literal(s.moduleSpecifier)) {
        const c = s.importClause
        const from = s.moduleSpecifier.text
        if (c?.isTypeOnly) continue
        const bound = []
        if (c?.name) bound.push([c.name.text, "default"])
        if (c?.namedBindings && ts.isNamespaceImport(c.namedBindings)) bound.push([c.namedBindings.name.text, "*"])
        if (c?.namedBindings && ts.isNamedImports(c.namedBindings)) {
          for (const e of c.namedBindings.elements) if (!e.isTypeOnly) bound.push([e.name.text, (e.propertyName ?? e.name).text])
          if (!bound.length && c.namedBindings.elements.length) continue
        }
        spec(from)
        for (const [name, imported] of bound) {
          if (seen.has(name)) coarse = "declares " + name + " twice"
          seen.add(name)
          decls[name] = { kind: "import", hash: digest(JSON.stringify([from, imported])), refs: [], spec: from, imported }
        }
        continue
      }
      if (ts.isExportDeclaration(s)) {
        if (s.isTypeOnly) continue
        const from = s.moduleSpecifier?.text
        if (from) spec(from)
        if (!s.exportClause) stars.push(from)
        else if (ts.isNamespaceExport(s.exportClause)) exports[s.exportClause.name.text] = { spec: from, imported: "*" }
        else for (const e of s.exportClause.elements) {
          if (e.isTypeOnly) continue
          const inner = (e.propertyName ?? e.name).text
          exports[e.name.text] = from ? { spec: from, imported: inner } : { local: inner }
        }
        continue
      }
      const exported = has(s, K.ExportKeyword)
      const publish = name => { if (exported) exports[has(s, K.DefaultKeyword) ? "default" : name] = { local: name } }
      if (ts.isFunctionDeclaration(s) && s.name) {
        publish(s.name.text)
        if (!declare(s.name.text, "function", [s], { node: s })) coarse = "declares " + s.name.text + " twice"
        continue
      }
      if (ts.isClassDeclaration(s) && s.name && inertClass(s)) {
        publish(s.name.text)
        if (!declare(s.name.text, "class", [s], { node: s })) coarse = "declares " + s.name.text + " twice"
        continue
      }
      if (ts.isVariableStatement(s) && (s.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Using && s.declarationList.declarations.every(d => ts.isIdentifier(d.name) && inert(d.initializer))) {
        const flags = s.declarationList.flags & ts.NodeFlags.BlockScoped
        for (const d of s.declarationList.declarations) {
          publish(d.name.text)
          if (!declare(d.name.text, flags === ts.NodeFlags.Const ? "const" : "let", [d], { node: d })) coarse = "declares " + d.name.text + " twice"
          decls[d.name.text].hash = digest(flags + decls[d.name.text].hash)
        }
        continue
      }
      for (const name of lexical([s], new Set())) { publish(name); seen.add(name); order.push(name) }
      if (ts.isExportAssignment(s)) exports.default = { local: "*residual" }
      hash(s, residual, [])
    }
    // An import that only types use is dropped. Its first use in code loads it.
    const used = new Set([residual, ...regions, ...Object.values(decls)].flatMap(p => [...p.refs]).map(baseName))
    for (const e of Object.values(exports)) if (e.local) used.add(e.local)
    const loaded = specs.filter(from => { const names = Object.keys(decls).filter(n => decls[n].spec === from); return !names.length || names.some(n => used.has(n)) })
    // Comments that choose the test environment or how JSX compiles.
    const pragmas = text.match(/@(?:(?:vitest|jest)-environment|jsx)\w*(?:-options)?[ \t]+[^\n*]*/g)
    residual.parts.push(JSON.stringify([specs, loaded, pragmas]))
    residual.end()
    // Decorators may read parameter types while the module loads.
    const decorated = n => ts.isDecorator(n) || Boolean(ts.forEachChild(n, decorated))
    if (/@\w/.test(text) && decorated(file)) coarse = "uses decorators"
    if (/import\.meta\.glob/.test(text)) coarse = "uses import.meta.glob"

    // A constant read before its line in load order would throw, so inert
    // declarations keep their relative order as part of the residual.
    const sequence = Object.keys(decls).filter(n => decls[n].kind !== "import" && decls[n].kind !== "function")
    const own = new Set([...Object.keys(decls), ...order])
    const pure = purity(decls, regions, own)
    for (const [name, d] of Object.entries(decls)) {
      if (d.node) {
        const node = d.node
        d.range = ts.isVariableDeclaration(node) ? [node.initializer?.getStart(file) ?? node.end, node.end] : [node.getStart(file), node.end]
        if (d.kind === "function") {
          // Splitting the signature from `export` lets a call replay cover it.
          const sig = piece("", null)
          for (const m of node.modifiers ?? []) sig.parts.push(m.getText(file))
          sig.end()
          d.modifiers = sig.hash
        }
        delete d.node
      }
      if (pure.has(name)) d.pure = pure.get(name)
    }
    return { residual: { hash: residual.hash, refs: residual.refs, names: order }, regions, decls, exports, stars, specs, globs, sequence, coarse,
      tops: file.statements.filter(s => !ambient(s)).map(s => line(s.getStart(file))), first: file.statements[0]?.getStart(file) ?? text.length }
  }

  // Which top-level functions compute their result from their arguments and
  // constants alone? The check is syntactic. The recorder adds the run-time
  // half: arguments, constants and results must be plain data.
  function purity(decls, regions, own) {
    const found = new Map()
    for (const [name, d] of Object.entries(decls)) {
      const node = d.node
      if (!node) continue
      const fn = ts.isFunctionDeclaration(node) ? node : ts.isVariableDeclaration(node) && d.kind === "const" && node.initializer &&
        (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) ? node.initializer : undefined
      const why = fn ? impure(fn) : d.kind === "const" ? impureData(node.initializer) : "is not a constant"
      if (why) { d.impure = why; continue }
      const mentioned = [d, ...regions.filter(r => r.owner === name)].flatMap(r => r.refs)
      const free = new Set(mentioned.map(r => baseName(r)))
      found.set(name, { fn: Boolean(fn), form: ts.isFunctionDeclaration(node) ? "declaration" : "expression",
        ...(!fn && { data: shape(node.initializer) }), deps: [...free].filter(r => r !== name && own.has(r)), globals: [...free].filter(r => !own.has(r)) })
    }
    // Remove functions that reach anything that is not itself pure.
    for (let more = true; more;) {
      more = false
      for (const [name, p] of found) {
        const bad = p.deps.find(r => !(found.has(r) || decls[r]?.kind === "import" && decls[r].imported !== "*"))
        const global = p.globals.find(g => !pureGlobals.has(g))
        if (!bad && !global) continue
        found.delete(name)
        decls[name].impure = "uses " + (bad ?? global)
        more = true
      }
    }
    return found
  }
  // How much of a constant could be changed by code that holds it.
  function shape(n) {
    while (erased(n) || ts.isParenthesizedExpression(n)) n = n.expression
    const frozen = ts.isCallExpression(n)
    if (frozen) n = n.arguments[0]
    while (erased(n) || ts.isParenthesizedExpression(n)) n = n.expression
    const leaf = e => { while (erased(e) || ts.isParenthesizedExpression(e)) e = e.expression
      return ts.isLiteralExpression(e) && !ts.isRegularExpressionLiteral(e) || ts.isPrefixUnaryExpression(e) || [K.TrueKeyword, K.FalseKeyword, K.NullKeyword].includes(e.kind) }
    if (leaf(n) || ts.isTemplateExpression(n)) return "primitive"
    if (ts.isArrayLiteralExpression(n) && n.elements.every(leaf)) return frozen ? "primitive" : "flat"
    if (ts.isObjectLiteralExpression(n) && n.properties.every(p => ts.isPropertyAssignment(p) && leaf(p.initializer))) return frozen ? "primitive" : "flat"
    if (ts.isNewExpression(n) && (n.arguments ?? []).every(a => a.elements.every(e => leaf(e) || ts.isArrayLiteralExpression(e) && e.elements.every(leaf)))) return "flat"
    return "nested"
  }
  function impureData(n) { return n && !(inert(n) && !regexState(n)) ? "is not constant data" : undefined }
  function regexState(n) {
    let found = false
    const visit = c => { if (ts.isRegularExpressionLiteral(c) && /\/[a-z]*[gy][a-z]*$/.test(c.text)) found = true; ts.forEachChild(c, visit) }
    visit(n)
    return found
  }
  function impure(fn) {
    if (fn.asteriskToken || has(fn, K.AsyncKeyword)) return "is asynchronous or a generator"
    let why
    const visit = n => {
      if (why || isType(n)) return
      if ([K.ThisKeyword, K.SuperKeyword].includes(n.kind)) why = "uses this"
      else if (ts.isMetaProperty(n)) why = "uses a meta property"
      else if (ts.isAwaitExpression(n) || ts.isYieldExpression(n)) why = "is asynchronous or a generator"
      else if (ts.isTaggedTemplateExpression(n) || ts.isJsxOpeningLikeElement(n) || ts.isJsxFragment(n) || ts.isClassLike(n)) why = "uses unsupported syntax"
      else if (ts.isCallExpression(n) && n.expression.kind === K.ImportKeyword) why = "loads a module"
      else if (ts.isIdentifier(n) && n.text === "arguments") why = "uses arguments"
      else if (ts.isPropertyAccessExpression(n) && impureMembers.has(n.name.text)) {
        const p = n.parent
        // Object.prototype.hasOwnProperty.call(x, y) only reads.
        const reads = n.name.text === "prototype" && ts.isPropertyAccessExpression(p) && ts.isPropertyAccessExpression(p.parent) && p.parent.name.text === "call"
        if (!reads) why = "uses ." + n.name.text
      } else if (ts.isBinaryExpression(n) && n.operatorToken.kind >= K.FirstAssignment && n.operatorToken.kind <= K.LastAssignment) why = assigned(n.left, fn)
      else if ((ts.isPrefixUnaryExpression(n) || ts.isPostfixUnaryExpression(n)) && [K.PlusPlusToken, K.MinusMinusToken].includes(n.operator)) why = assigned(n.operand, fn)
      else if (ts.isDeleteExpression(n)) why = assigned(n.expression, fn)
      ts.forEachChild(n, visit)
    }
    visit(fn)
    return why
  }
  function assigned(target, fn) {
    while (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target) || erased(target) || ts.isParenthesizedExpression(target)) target = target.expression
    if (!ts.isIdentifier(target)) return ts.isArrayLiteralExpression(target) || ts.isObjectLiteralExpression(target) || ts.isCallExpression(target) ? "assigns through a pattern" : undefined
    for (let n = target.parent; n; n = n.parent) {
      if (scopeOf(n)?.has(target.text)) return undefined
      if (n === fn) break
    }
    return "assigns " + target.text
  }
}
