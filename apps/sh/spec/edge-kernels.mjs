// Z3 proofs of the small arithmetic and decision kernels at the edges of the
// product: duration labels, terminal surface sizing, credential masking, the
// workspace build cache, session and OAuth token lifetimes, public source import
// budgets, the CI run projection, canary scheduling and freshness, Code Mode
// sleep and realm budgets, and the pricing calculator.
//
// Every checked expression, guard and constant is parsed from production source.
// Translation is sort-checked (Int, Real, Bool), refuses nonlinear products and
// throws on any syntax it does not model, so an edit to a kernel either changes
// the proof obligation or stops the run. Each query needs a witness for its
// domain (sat) and an unsatisfiable negated claim (unsat); unknown fails.
//
// Timestamps, byte counts and whole minutes are Int. Sizes reported by a browser
// and durations requested by guest code are Real. NaN and infinities enter only
// through the Boolean results of the production finiteness checks.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import ts from "typescript"

function source(path) {
  const text = readFileSync(new URL("../" + path, import.meta.url), "utf8")
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  assert.equal(file.parseDiagnostics.length, 0, path + ": parse diagnostics")
  const nodes = []
  ;(function walk(n) {
    nodes.push(n)
    ts.forEachChild(n, walk)
  })(file)
  const pick = (what, test, count = 1) => {
    const found = nodes.filter(test)
    assert.equal(found.length, count, path + ": expected " + count + " of " + what + ", got " + found.length)
    return found
  }
  return {
    init: name => pick("const " + name, n => ts.isVariableDeclaration(n) && n.name.getText() === name)[0].initializer,
    guard: prefix => pick("if " + prefix, n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix))[0],
    exact: (snippet, count = 1) => pick(snippet, n => ts.isBinaryExpression(n) && n.getText() === snippet, count),
    pick,
  }
}

const I = (s, k = false) => ({ s, t: "Int", k })
const R = s => ({ s, t: "Real", k: false })
const B = s => ({ s, t: "Bool", k: false })
const toReal = v => {
  assert.notEqual(v.t, "Bool", "Boolean used as a number: " + v.s)
  return v.t === "Real" ? v.s : "(to_real " + v.s + ")"
}
const numeric = (op, a, b) => a.t === "Int" && b.t === "Int"
  ? I("(" + op + " " + a.s + " " + b.s + ")", a.k && b.k)
  : R("(" + op + " " + toReal(a) + " " + toReal(b) + ")")
const compare = (op, a, b) => {
  if (a.t === "Bool" || b.t === "Bool") {
    assert(a.t === b.t && (op === "=" || op === "distinct"), "Unmodeled Boolean comparison")
    return B("(" + op + " " + a.s + " " + b.s + ")")
  }
  return a.t === "Int" && b.t === "Int"
    ? B("(" + op + " " + a.s + " " + b.s + ")")
    : B("(" + op + " " + toReal(a) + " " + toReal(b) + ")")
}
const choose = (cond, a, b) => {
  assert.equal(cond.t, "Bool", "Condition is not Boolean: " + cond.s)
  if (a.t === b.t) return { s: "(ite " + cond.s + " " + a.s + " " + b.s + ")", t: a.t, k: false }
  return R("(ite " + cond.s + " " + toReal(a) + " " + toReal(b) + ")")
}
const logical = (op, a, b) => {
  assert(a.t === "Bool" && b.t === "Bool", "Logical operand is not Boolean")
  return B("(" + op + " " + a.s + " " + b.s + ")")
}
const arithmetic = new Set(["+", "-", "*"])
const comparisons = new Map(Object.entries({ "===": "=", "!==": "distinct", ">": ">", ">=": ">=", "<": "<", "<=": "<=" }))
const connectives = new Map(Object.entries({ "&&": "and", "||": "or" }))

function literal(node) {
  const value = Number(node.text.replaceAll("_", ""))
  assert(Number.isSafeInteger(value) && value >= 0, "Unmodeled literal: " + node.getText())
  return String(value)
}
function divisor(node) {
  assert(ts.isNumericLiteral(node) && literal(node) !== "0", "Unmodeled divisor: " + node.getText())
  return literal(node)
}
const unwrap = node => {
  while (ts.isParenthesizedExpression(node)) node = node.expression
  return node
}

function translate(node, env = {}) {
  const text = node.getText()
  if (Object.hasOwn(env, text)) return env[text]
  const emit = n => translate(n, env)
  if (ts.isNumericLiteral(node)) return I(literal(node), true)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return B("true")
  if (node.kind === ts.SyntaxKind.FalseKeyword) return B("false")
  if (ts.isParenthesizedExpression(node)) return emit(node.expression)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    const operand = emit(node.operand)
    assert.equal(operand.t, "Bool", "Negated operand is not Boolean: " + text)
    return B("(not " + operand.s + ")")
  }
  if (ts.isConditionalExpression(node)) return choose(emit(node.condition), emit(node.whenTrue), emit(node.whenFalse))
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.getText()
    if (arithmetic.has(op)) {
      const [a, b] = [emit(node.left), emit(node.right)]
      assert(op !== "*" || a.k || b.k, "Nonlinear product: " + text)
      return numeric(op, a, b)
    }
    if (comparisons.has(op)) return compare(comparisons.get(op), emit(node.left), emit(node.right))
    if (connectives.has(op)) return logical(connectives.get(op), emit(node.left), emit(node.right))
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText()
    if ((callee === "Math.max" || callee === "Math.min") && node.arguments.length === 2) {
      const [a, b] = node.arguments.map(emit)
      return choose(compare(callee === "Math.max" ? ">=" : "<=", a, b), a, b)
    }
    if ((callee === "Math.floor" || callee === "Math.ceil") && node.arguments.length === 1) {
      const arg = unwrap(node.arguments[0])
      if (callee === "Math.floor" && ts.isBinaryExpression(arg) && arg.operatorToken.getText() === "%") {
        // For a whole x >= 0 and positive literals a and b, floor((x / a) % b) is (x div a) mod b.
        const inner = unwrap(arg.left)
        assert(ts.isBinaryExpression(inner) && inner.operatorToken.getText() === "/", "Unmodeled remainder: " + text)
        const value = emit(inner.left)
        assert.equal(value.t, "Int", "Remainder is modeled on whole numbers only: " + text)
        return I("(mod (div " + value.s + " " + divisor(inner.right) + ") " + divisor(arg.right) + ")")
      }
      if (ts.isBinaryExpression(arg) && arg.operatorToken.getText() === "/") {
        const value = emit(arg.left)
        assert.equal(value.t, "Int", "Division is modeled on whole numbers only: " + text)
        // SMT-LIB div rounds toward negative infinity for a positive divisor.
        const quotient = n => "(div " + n + " " + divisor(arg.right) + ")"
        return I(callee === "Math.floor" ? quotient(value.s) : "(- " + quotient("(- " + value.s + ")") + ")")
      }
      const value = emit(arg)
      if (value.t === "Int") return value
      if (callee === "Math.floor") return I("(to_int " + toReal(value) + ")")
    }
    if (callee === "Math.trunc" && node.arguments.length === 1) {
      const value = emit(node.arguments[0])
      if (value.t === "Int") return value
      const x = toReal(value)
      return I("(ite (>= " + x + " 0.0) (to_int " + x + ") (- (to_int (- " + x + "))))")
    }
  }
  throw new Error("Unmodeled expression: " + text)
}

function property(object, name) {
  assert(ts.isObjectLiteralExpression(object), "Expected an object literal")
  const found = object.properties.filter(p => ts.isPropertyAssignment(p) && p.name.getText() === name)
  assert.equal(found.length, 1, "Expected one property " + name)
  return found[0].initializer
}
const flat = node => node.getText().replaceAll(/\s+/g, " ")

const checks = []
function prove(name, declarations, domain, claim) {
  checks.push({ name, query: `
(reset)
(set-option :timeout 5000)
${declarations.join("\n")}
(assert ${domain})
(check-sat)
(assert (not ${claim}))
(check-sat)` })
}
const declare = sort => names => names.split(" ").map(n => "(declare-const " + n + " " + sort + ")").join("\n")
const ints = declare("Int")
const reals = declare("Real")
const bools = declare("Bool")
const def = (name, value, params = "") => "(define-fun " + name + " (" + params + ") " + value.t + " " + value.s + ")"

// ---------------------------------------------------------------------------
// 1. Duration labels in the CI viewer (src/ui/CiLayout.ts). Branch 0 prints
// milliseconds, 1 prints tenths of a second, 2 prints minutes and seconds.
// ---------------------------------------------------------------------------
const ciLayout = source("src/ui/CiLayout.ts")
const durationFn = ciLayout.pick("function duration", n => ts.isFunctionDeclaration(n) && n.name?.text === "duration")[0]
const durationStmts = durationFn.body.statements
assert.equal(durationStmts.length, 3, "duration: expected two guarded returns and a final return")
const [subSecond, subMinute, longReturn] = durationStmts
for (const guard of [subSecond, subMinute]) {
  assert(ts.isIfStatement(guard) && ts.isReturnStatement(guard.thenStatement) && !guard.elseStatement, "duration: unexpected guard")
}
assert(ts.isReturnStatement(longReturn) && longReturn.expression, "duration: expected a final return")
const floors = []
;(function walk(n) {
  if (ts.isCallExpression(n) && n.expression.getText() === "Math.floor") floors.push(n)
  ts.forEachChild(n, walk)
})(longReturn.expression)
assert.equal(floors.length, 2, "duration: expected a minutes and a seconds term")
assert.equal(
  longReturn.expression.getText().replace(floors[0].getText(), "M").replace(floors[1].getText(), "S"),
  'M + "m " + S + "s"',
  "duration: the long form must print minutes before seconds",
)
const msEnv = { ms: I("ms") }
prove("duration labels: a minute or more prints whole minutes and 0..59 seconds that locate the elapsed second", [
  ints("ms"),
  def("branch", choose(translate(subSecond.expression, msEnv), I("0"), choose(translate(subMinute.expression, msEnv), I("1"), I("2")))),
  def("minutes", translate(floors[0], msEnv)),
  def("seconds", translate(floors[1], msEnv)),
], "(<= 0 ms 604800000)",
`(and (= (= branch 0) (< ms 1000)) (= (= branch 1) (and (>= ms 1000) (< ms 60000))) (= (= branch 2) (>= ms 60000))
      (=> (= branch 2) (and (>= minutes 1) (<= 0 seconds 59)
        (<= (+ (* minutes 60000) (* seconds 1000)) ms)
        (< ms (+ (* minutes 60000) (* seconds 1000) 1000)))))`)

// ---------------------------------------------------------------------------
// 2. Terminal surface sizing (src/ui/TerminalMount.ts) and its composition with
// the session coordinator's clamp (worker/SandboxObject.ts).
// ---------------------------------------------------------------------------
const mount = source("src/ui/TerminalMount.ts")
const surfaceGuard = mount.guard("!Number.isFinite(cols)")
assert(ts.isReturnStatement(surfaceGuard.thenStatement) && !surfaceGuard.thenStatement.expression && !surfaceGuard.elseStatement,
  "TerminalMount.ts: an unusable surface size must be ignored")
const sentSize = name => {
  const prop = mount.pick("latestSize." + name, n => ts.isPropertyAssignment(n) && n.name.getText() === name &&
    n.initializer.getText().startsWith("Math.min(65535"))[0]
  assert(ts.isBinaryExpression(prop.parent.parent) && prop.parent.parent.left.getText() === "latestSize" &&
    surfaceGuard.pos < prop.pos, "TerminalMount.ts: the truncated size must become latestSize after the guard")
  return prop.initializer
}
const surfaceEnv = { "Number.isFinite(cols)": B("finC"), "Number.isFinite(rows)": B("finR"), cols: R("c"), rows: R("r") }
const coordinator = source("worker/SandboxObject.ts")
const surface = [
  reals("c r"), bools("finC finR"),
  def("ignored", translate(surfaceGuard.expression, surfaceEnv)),
  def("sentCols", translate(sentSize("cols"), surfaceEnv)),
  def("sentRows", translate(sentSize("rows"), surfaceEnv)),
  def("ptyCols", translate(coordinator.init("cols"), { "msg.cols": I("sentCols") })),
  def("ptyRows", translate(coordinator.init("rows"), { "msg.rows": I("sentRows") })),
]
prove("terminal surface: an accepted size is sent as whole cells within 1..65535 and is never rounded up", surface,
  "(not ignored)",
  `(and finC finR (<= 1 sentCols 65535) (<= 1 sentRows 65535)
        (<= (to_real sentCols) c) (<= (to_real sentRows) r)
        (=> (< c 65536.0) (< c (to_real (+ sentCols 1))))
        (=> (< r 65536.0) (< r (to_real (+ sentRows 1)))))`)
prove("terminal surface: through the coordinator an in-range surface keeps its whole-cell size and every other size saturates", surface,
  "(not ignored)",
  `(and (<= 10 ptyCols 400) (<= 4 ptyRows 200)
        (=> (and (<= 10.0 c) (< c 401.0)) (and (= ptyCols sentCols) (<= (to_real ptyCols) c) (< c (to_real (+ ptyCols 1)))))
        (=> (and (<= 4.0 r) (< r 201.0)) (and (= ptyRows sentRows) (<= (to_real ptyRows) r) (< r (to_real (+ ptyRows 1)))))
        (=> (< c 10.0) (= ptyCols 10)) (=> (>= c 400.0) (= ptyCols 400))
        (=> (< r 4.0) (= ptyRows 4)) (=> (>= r 200.0) (= ptyRows 200)))`)

// ---------------------------------------------------------------------------
// 3. Streaming credential masking (worker/Redaction.ts). `visible` is how much
// of a held-back candidate has already reached the screen.
// ---------------------------------------------------------------------------
const redaction = source("worker/Redaction.ts")
const visibleFn = redaction.init("visible")
assert(ts.isArrowFunction(visibleFn) && visibleFn.parameters.length === 1 && visibleFn.parameters[0].name.getText() === "prefix",
  "Redaction.ts: visible must take the candidate prefix")
assert.equal(redaction.init("shown").getText(), "visible(this.#pending)", "Redaction.ts: shown must be the pending prefix already sent")
const sliceStarts = redaction.pick("slice start", n => ts.isCallExpression(n) && n.getText() === "Math.max(offset, shown)", 2)
for (const start of sliceStarts) {
  assert(ts.isCallExpression(start.parent) && start.parent.expression.getText() === "text.slice" && start.parent.arguments[0] === start,
    "Redaction.ts: Math.max(offset, shown) must be where output resumes")
}
prove("credential masking: only the fixed public prefix of a candidate is ever echoed and nothing already shown is echoed twice", [
  ints("len pendingLen offset"), bools("hub pendingHub"),
  def("visible", translate(visibleFn.body, { "prefix.length": I("len"), 'prefix.startsWith("s")': B("hub") }), "(len Int) (hub Bool)"),
  "(define-fun shown () Int (visible pendingLen pendingHub))",
  def("resume", translate(sliceStarts[0], { offset: I("offset"), shown: I("shown") })),
], "(and (>= len 0) (>= pendingLen 0) (>= offset 0))",
`(and (<= 0 (visible len hub) len) (<= (visible len hub) (ite hub 3 2))
      (=> (>= len 3) (= (visible len hub) (ite hub 3 2)))
      (=> (<= len 2) (= (visible len hub) len))
      (>= resume shown) (>= resume offset) (or (= resume shown) (= resume offset)))`)

// ---------------------------------------------------------------------------
// 4. Workspace build cache (worker/cloud/Cache.ts): the in-memory presence set
// and the per-workspace action table.
// ---------------------------------------------------------------------------
const cache = source("worker/cloud/Cache.ts")
const maxKnown = translate(cache.init("MAX_KNOWN_PRESENT"))
const markFn = cache.init("markPresent")
assert(ts.isArrowFunction(markFn) && ts.isBlock(markFn.body) && markFn.body.statements.length === 3, "Cache.ts: unexpected markPresent body")
const [knownReturn, fullGuard, addKey] = markFn.body.statements
assert.equal(flat(knownReturn), "if (knownPresent.has(key)) return", "Cache.ts: a known key must not be re-added")
assert(ts.isIfStatement(fullGuard) && !fullGuard.elseStatement && ts.isBlock(fullGuard.thenStatement), "Cache.ts: expected the capacity guard")
assert.deepEqual(fullGuard.thenStatement.statements.map(flat), [
  "const oldest = knownPresent.values().next().value",
  "if (oldest !== undefined) knownPresent.delete(oldest)",
], "Cache.ts: a full set must drop exactly its oldest key")
assert.equal(flat(addKey), "knownPresent.add(key)", "Cache.ts: markPresent must end by adding the key")
// The first value of a non-empty Set is defined, and it cannot be the absent key being added.
prove("build cache: the presence set never exceeds its capacity and only a new key at capacity displaces an old one", [
  ints("size"), bools("present"),
  def("full", translate(fullGuard.expression, { "knownPresent.size": I("size"), MAX_KNOWN_PRESENT: maxKnown })),
  "(define-fun size2 () Int (ite present size (+ (ite full (- size 1) size) 1)))",
], "(and (<= 0 size " + maxKnown.s + ") (=> present (>= size 1)))",
`(and (<= 1 size2 ${maxKnown.s}) (>= size2 size)
      (=> present (= size2 size))
      (=> (and (not present) (< size ${maxKnown.s})) (= size2 (+ size 1)))
      (=> (and (not present) (= size ${maxKnown.s})) (= size2 size)))`)

const sqlLiteral = prefix => cache.pick("SQL " + prefix, n => ts.isStringLiteral(n) && n.text.startsWith(prefix))[0]
const probeSql = sqlLiteral("SELECT 1 FROM cloud_actions")
const evictSql = sqlLiteral("DELETE FROM cloud_actions WHERE rowid IN")
const insertSql = sqlLiteral("INSERT INTO cloud_actions VALUES")
const probeMatch = /^SELECT 1 FROM cloud_actions WHERE workspace=\? LIMIT 1 OFFSET (\d+)$/.exec(probeSql.text)
const evictMatch = /^DELETE FROM cloud_actions WHERE rowid IN \(SELECT rowid FROM cloud_actions WHERE workspace=\? ORDER BY rowid DESC LIMIT -1 OFFSET (\d+)\)$/.exec(evictSql.text)
assert(probeMatch && evictMatch, "Cache.ts: unexpected action cache retention SQL")
assert(cache.init("hasOverflow").getText().endsWith(".toArray().length > 0"), "Cache.ts: overflow must mean the probe returned a row")
const overflowGuard = cache.guard("hasOverflow")
assert(overflowGuard.thenStatement.getText().includes(evictSql.getText()) && !overflowGuard.elseStatement &&
  probeSql.pos < overflowGuard.pos && overflowGuard.pos < insertSql.pos, "Cache.ts: eviction must follow the probe and precede the insert")
// LIMIT 1 OFFSET k yields a row iff more than k rows exist; ORDER BY rowid DESC
// LIMIT -1 OFFSET k selects every row older than the newest k.
prove("build cache: an insert keeps a workspace within one row above the retained window and never evicts below it", [
  ints("rows"),
  "(define-fun probe () Int " + probeMatch[1] + ")",
  "(define-fun keep () Int " + evictMatch[1] + ")",
  "(define-fun overflow () Bool (> rows probe))",
  "(define-fun after () Int (+ (ite overflow (ite (<= rows keep) rows keep) rows) 1))",
], "(>= rows 0)",
`(and (= keep (+ probe 1))
      (=> (<= rows (+ keep 1)) (<= after (+ keep 1)))
      (=> (not overflow) (= after (+ rows 1)))
      (=> overflow (= after (+ keep 1)))
      (<= after (+ rows 1)))`)

// ---------------------------------------------------------------------------
// 5. Signed token lifetimes (worker/Auth.ts, worker/Router.ts). Both signers
// stamp the same expiry and both verifiers apply the same comparison.
// ---------------------------------------------------------------------------
const auth = source("worker/Auth.ts")
const stamps = auth.pick("exp stamp", n => ts.isPropertyAssignment(n) && n.name.getText() === "exp", 2)
assert.equal(stamps[0].initializer.getText(), stamps[1].initializer.getText(), "Auth.ts: session and OAuth state must stamp expiry identically")
const expiryChecks = auth.exact("parsed.exp < Math.floor(Date.now() / 1000)", 2)
assert.deepEqual(expiryChecks.map(check => flat(check.parent)), [
  'typeof parsed.exp === "number" && parsed.exp < Math.floor(Date.now() / 1000)',
  'typeof parsed.exp !== "number" || parsed.exp < Math.floor(Date.now() / 1000)',
], "Auth.ts: unexpected expiry checks")
for (const check of expiryChecks) {
  assert(ts.isIfStatement(check.parent.parent) && flat(check.parent.parent.thenStatement) === "return null",
    "Auth.ts: an expired token must verify to null")
}
const defaultOf = (fn, param) => {
  const decl = auth.init(fn)
  assert(ts.isArrowFunction(decl), "Auth.ts: " + fn + " must be an arrow function")
  const found = decl.parameters.filter(p => p.name.getText() === param)
  assert(found.length === 1 && found[0].initializer, "Auth.ts: " + fn + " must default " + param)
  return translate(found[0].initializer)
}
const delegated = source("worker/Router.ts").pick("delegated token mint", n => ts.isCallExpression(n) &&
  n.expression.getText() === "signUserToken" && n.arguments.length === 4)[0]
assert.equal(delegated.arguments[3].getText(), '"delegated"', "Router.ts: the four-argument mint must be the delegated token")
const lifetimes = [
  ints("signMs verifyMs life"),
  def("expiry", translate(stamps[0].initializer, { "Date.now()": I("signMs"), ttlSeconds: I("ttl") }), "(ttl Int)"),
  def("rejected", translate(expiryChecks[0], { "parsed.exp": I("(expiry ttl)"), "Date.now()": I("verifyMs") }), "(ttl Int)"),
  def("sessionTtl", defaultOf("signUserToken", "ttlSeconds")),
  def("sessionMaxAge", defaultOf("sessionCookieHeader", "maxAge")),
  def("stateTtl", defaultOf("signOAuthState", "ttlSeconds")),
  def("stateMaxAge", defaultOf("oauthStateCookieHeader", "maxAge")),
  def("delegatedTtl", translate(delegated.arguments[2])),
]
const clock = "(and (<= 0 signMs 4000000000000) (<= signMs verifyMs) (<= 0 life 100000000))"
prove("token lifetime: a token verifies for its whole lifetime and is refused within one second after it", lifetimes, clock,
  `(and (= (rejected life) (> (div verifyMs 1000) (+ (div signMs 1000) life)))
        (=> (<= (- verifyMs signMs) (* life 1000)) (not (rejected life)))
        (=> (>= (- verifyMs signMs) (* (+ life 1) 1000)) (rejected life)))`)
prove("token lifetime: a cookie the browser still holds never carries an expired token, and delegation outlives OAuth state but not a session", lifetimes, clock,
  `(and (= sessionTtl sessionMaxAge) (= stateTtl stateMaxAge)
        (=> (< (- verifyMs signMs) (* sessionMaxAge 1000)) (not (rejected sessionTtl)))
        (=> (< (- verifyMs signMs) (* stateMaxAge 1000)) (not (rejected stateTtl)))
        (< stateTtl delegatedTtl) (< delegatedTtl sessionTtl))`)

// ---------------------------------------------------------------------------
// 6. Public source import (worker/PublicSource.ts): the rate-limit retry time
// and the file, directory, byte and path budgets. `make` refuses any policy
// field that is not a positive safe integer, which is the domain used here.
// ---------------------------------------------------------------------------
const imports = source("worker/PublicSource.ts")
const policyGuard = imports.guard("Object.values(policy).some")
assert(flat(policyGuard.expression).includes("!Number.isSafeInteger(n) || n <= 0") && policyGuard.thenStatement.getText().includes('refuse("invalid_policy")'),
  "PublicSource.ts: non-positive policy fields must be refused")
const deadlineFilter = imports.pick("deadline filter", n => ts.isArrowFunction(n) && n.getText().startsWith("(value): value is number"))[0]
assert(imports.init("deadlines").getText().includes(".filter(") && deadlineFilter.pos > imports.init("deadlines").pos,
  "PublicSource.ts: deadlines must be filtered before use")
prove("source import: a rate-limit retry time is a whole second, never early, under one second late and a valid date", [
  ints("now latest"), bools("known"),
  def("admissible", translate(deadlineFilter.body, {
    'typeof value === "number"': B("true"), "Number.isSafeInteger(value)": B("true"), value: I("d"), now: I("now"),
  }), "(d Int)"),
  def("retry", translate(imports.init("retryAtMs"), { "deadlines.length": B("known"), "Math.max(...deadlines)": I("latest"), now: I("now") })),
], "(and (<= 0 now 4000000000000000) (=> known (admissible latest)))",
`(and (= (mod retry 1000) 0) (>= retry now)
      (=> known (and (>= retry latest) (< retry (+ latest 1000)) (<= retry 8640000000000000)))
      (=> (not known) (and (>= retry (+ now 60000)) (< retry (+ now 61000)))))`)

const sizeGuard = imports.guard("e.size === undefined")
const budgetGuard = imports.guard("files.length >= policy.maxFiles")
const accumulate = imports.pick("total += e.size", n => ts.isBinaryExpression(n) && n.operatorToken.getText() === "+=" && n.left.getText() === "total")[0]
assert.equal(accumulate.right.getText(), "e.size", "PublicSource.ts: total must accumulate the declared size")
assert(sizeGuard.pos < accumulate.pos && accumulate.pos < budgetGuard.pos, "PublicSource.ts: size check, accumulation and budget check are out of order")
assert(sizeGuard.thenStatement.getText().includes('refuse("blob_budget")') && budgetGuard.thenStatement.getText().includes('refuse("source_budget")'),
  "PublicSource.ts: unexpected budget refusals")
assert(ts.isBinaryExpression(budgetGuard.expression) && budgetGuard.expression.operatorToken.getText() === "||", "PublicSource.ts: expected file-count or byte budget")
const policyEnv = {
  "policy.maxFiles": I("maxFiles"), "policy.maxTrees": I("maxTrees"), "policy.maxBlobBytes": I("maxBlob"),
  "policy.maxTotalBytes": I("maxTotal"), "policy.maxPathBytes": I("maxPath"), "policy.maxDepth": I("maxDepth"),
}
const positivePolicy = "(and (>= maxFiles 1) (>= maxTrees 1) (>= maxBlob 1) (>= maxTotal 1) (>= maxPath 1) (>= maxDepth 1))"
prove("source import: a file is admitted exactly when its size is declared and it fits the per-file, file-count and total-byte budgets", [
  ints("maxFiles maxTrees maxBlob maxTotal maxPath maxDepth files total size"), bools("hasSize safe"),
  def("badSize", translate(sizeGuard.expression, {
    ...policyEnv, "e.size === undefined": B("(not hasSize)"), "Number.isSafeInteger(e.size)": B("safe"), "e.size": I("size"),
  })),
  def("overBudget", translate(budgetGuard.expression, { ...policyEnv, "files.length": I("files"), total: I("(+ total size)") })),
  "(define-fun admitted () Bool (and (not badSize) (not overBudget)))",
], "(and " + positivePolicy + " (<= 0 files maxFiles) (<= 0 total maxTotal))",
`(and (=> admitted (and hasSize safe (<= 0 size maxBlob) (<= (+ files 1) maxFiles) (<= total (+ total size)) (<= (+ total size) maxTotal)))
      (=> (and hasSize safe (<= 0 size maxBlob) (< files maxFiles) (<= (+ total size) maxTotal)) admitted))`)

const listingGuard = imports.guard("response.tree.length > policy.maxFiles + policy.maxTrees - 1")
const treeGuard = imports.guard("treeIds.size > policy.maxTrees")
assert(imports.init("treeIds").getText().includes('[["", pin.treeSha]]'), "PublicSource.ts: the root tree must be counted from the start")
assert(listingGuard.pos < treeGuard.pos && treeGuard.pos < budgetGuard.pos, "PublicSource.ts: the listing bound must come first")
// A listing of f files and d directories: the root makes d + 1 trees, and the
// file-count check runs before each push, so the last file sees f - 1 files.
prove("source import: the early listing-length refusal is exactly the union of the file and directory budgets", [
  ints("maxFiles maxTrees maxBlob maxTotal maxPath maxDepth f d"),
  def("early", translate(listingGuard.expression, { ...policyEnv, "response.tree.length": I("(+ f d)") })),
  def("treesOver", translate(treeGuard.expression, { ...policyEnv, "treeIds.size": I("(+ d 1)") })),
  "(define-fun filesOver () Bool (and (>= f 1) " + translate(budgetGuard.expression.left, { ...policyEnv, "files.length": I("(- f 1)") }).s + "))",
], "(and " + positivePolicy + " (>= f 0) (>= d 0))",
`(and (=> early (or treesOver filesOver))
      (= filesOver (> f maxFiles)) (= treesOver (> (+ d 1) maxTrees))
      (=> (and (= f maxFiles) (= (+ d 1) maxTrees)) (and (not early) (not treesOver) (not filesOver))))`)

const listedPath = imports.guard("text(e.path).length > policy.maxPathBytes")
const readPath = imports.exact("text(entry.path).length > Math.min(policy.maxPathBytes, 0xffff)")[0]
assert(listedPath.thenStatement.getText().includes('refuse("path_budget")'), "PublicSource.ts: unexpected path refusal")
prove("source import: listing and reading a file enforce the same path-length budget, capped at the manifest's 16-bit limit", [
  ints("maxFiles maxTrees maxBlob maxTotal maxPath maxDepth len depth"),
  def("listRefused", translate(listedPath.expression, { ...policyEnv, "text(e.path).length": I("len"), "parts.length": I("depth") })),
  def("readRefused", translate(readPath, { ...policyEnv, "text(entry.path).length": I("len") })),
], "(and " + positivePolicy + " (>= len 0) (>= depth 0))",
`(and (=> (<= depth maxDepth) (= listRefused readRefused))
      (=> readRefused listRefused)
      (=> (not listRefused) (and (<= len maxPath) (<= len 65535) (<= depth maxDepth))))`)

// ---------------------------------------------------------------------------
// 7. CI run projection read by the viewer (worker/cloud/CiView.ts).
// Status encoding: 0 passed, 1 failed, 2 interrupted, 3 running.
// ---------------------------------------------------------------------------
const ciView = source("worker/cloud/CiView.ts")
const liveDuration = ciView.pick("durationMs", n => ts.isPropertyAssignment(n) && n.name.getText() === "durationMs" &&
  n.initializer.getText().startsWith("result?.durationMs ??"))[0].initializer
assert(ts.isBinaryExpression(liveDuration) && liveDuration.operatorToken.getText() === "??" && liveDuration.left.getText() === "result?.durationMs",
  "CiView.ts: a receipt's own duration must win")
const shownResults = ciView.pick("results", n => ts.isPropertyAssignment(n) && n.name.getText() === "results" &&
  ts.isConditionalExpression(n.initializer))[0].initializer
assert.equal(shownResults.whenFalse.getText(), "[]", "CiView.ts: withheld results must be an empty list")
const runEnv = {
  "result?.exitCode === 0": B("(and receipt (= code 0))"), "result?.exitCode === 1": B("(and receipt (= code 1))"),
  result: B("receipt"), "now()": I("now"), "Number(last.deadline)": I("deadline"), "Number(last.started)": I("started"),
  '"passed"': I("0"), '"failed"': I("1"), '"interrupted"': I("2"), '"running"': I("3"),
  "last.rows": B("hasRows"), status: I("status"),
}
const run = [
  ints("now deadline started code"), bools("receipt hasRows"),
  def("status", translate(ciView.init("status"), runEnv)),
  def("elapsed", translate(liveDuration.right, runEnv)),
  def("shown", translate(shownResults.condition, runEnv)),
]
const runClock = "(and (>= now 0) (>= started 0) (>= deadline started))"
prove("ci projection: without a receipt a run is running exactly until its deadline and its duration freezes there", run,
  "(and " + runClock + " (not receipt))",
  `(and (= (= status 3) (<= now deadline)) (= (= status 2) (> now deadline))
        (<= 0 elapsed (- deadline started))
        (=> (and (<= started now) (<= now deadline)) (= elapsed (- now started)))
        (=> (>= now deadline) (= elapsed (- deadline started)))
        (=> (< now started) (= elapsed 0)))`)
prove("ci projection: a receipt alone decides the verdict at any time and partial results are withheld only when interrupted", run,
  "(and " + runClock + " receipt)",
  `(and (= (= status 0) (= code 0)) (= (= status 1) (= code 1))
        (= (= status 2) (and (distinct code 0) (distinct code 1))) (distinct status 3)
        (= shown (and hasRows (distinct status 2))))`)

// ---------------------------------------------------------------------------
// 8. Canary scheduling and freshness (src/canary/runner.ts, cli.ts, probes.ts).
// ---------------------------------------------------------------------------
const runner = source("src/canary/runner.ts")
const poolLength = runner.pick("worker pool", n => ts.isPropertyAssignment(n) && n.name.getText() === "length" &&
  n.initializer.getText() === "workerCount")
assert.equal(poolLength.length, 1, "runner.ts: the pool must be sized by workerCount")
prove("canary pool: at least one worker runs, never more than the limit or the work, and exactly the limit when work is plentiful", [
  ints("limit items"),
  def("workers", translate(runner.init("workerCount"), { limit: I("limit"), "items.length": I("items") })),
], "(>= items 0)",
`(and (>= workers 1) (<= workers (ite (>= items 1) items 1))
      (=> (>= limit 1) (<= workers limit))
      (=> (and (>= limit 1) (>= items limit)) (= workers limit))
      (=> (<= limit 0) (= workers 1)))`)

const cli = source("src/canary/cli.ts")
const certOk = cli.pick("ok: daysRemaining >= 0", n => ts.isPropertyAssignment(n) && n.name.getText() === "ok" &&
  n.initializer.getText() === "daysRemaining >= 0")[0].initializer
const certError = cli.pick("expired certificate error", n => ts.isConditionalExpression(n) && n.condition.getText() === "daysRemaining < 0")[0]
assert(certError.whenTrue.getText().includes("TLS certificate expired") && certError.whenFalse.getText() === "{}",
  "cli.ts: only an expired certificate reports an error")
const daysEnv = { expiresAt: I("expires"), "Date.now()": I("now"), daysRemaining: I("days") }
prove("canary tls: a certificate passes exactly until its expiry instant and reports whole days remaining, rounded down", [
  ints("expires now"),
  def("days", translate(cli.init("daysRemaining"), daysEnv)),
  def("ok", translate(certOk, daysEnv)),
  def("hasError", translate(certError.condition, daysEnv)),
], "(and (<= 0 now 4000000000000) (<= 0 expires 8000000000000))",
`(and (= ok (>= expires now)) (= hasError (not ok))
      (<= (* days 86400000) (- expires now)) (< (- expires now) (* (+ days 1) 86400000))
      (=> (< expires now) (<= days (- 1))))`)

const probes = source("src/canary/probes.ts")
const futureGuard = probes.guard("ageMs < 0")
const staleGuard = probes.guard("ageMs >= STATUS_FRESHNESS_MAX_AGE_MS")
assert(futureGuard.pos < staleGuard.pos && futureGuard.thenStatement.getText().includes("from the future") &&
  staleGuard.thenStatement.getText().includes("is stale"), "probes.ts: unexpected snapshot freshness refusals")
const ageEnv = {
  "ctx.now()": I("now"), at: I("taken"), ageMs: I("age"),
  STATUS_FRESHNESS_MAX_AGE_MS: translate(probes.init("STATUS_FRESHNESS_MAX_AGE_MS")),
}
prove("canary status probe: a snapshot is fresh for exactly five minutes from its own timestamp and never when it is from the future", [
  ints("now taken"),
  def("age", translate(probes.init("ageMs"), ageEnv)),
  def("verdict", choose(translate(futureGuard.expression, ageEnv), I("1"), choose(translate(staleGuard.expression, ageEnv), I("2"), I("0")))),
], "(and (>= now 0) (>= taken 0))",
`(and (= (= verdict 0) (and (<= taken now) (< now (+ taken 300000))))
      (= (= verdict 1) (> taken now))
      (= (= verdict 2) (>= now (+ taken 300000))))`)

// ---------------------------------------------------------------------------
// 9. Code Mode guest sleep and realm budgets (worker/CodeModeMcp.ts).
// ---------------------------------------------------------------------------
const mcp = source("worker/CodeModeMcp.ts")
const sleepMs = mcp.pick("sleep duration", n => ts.isVariableDeclaration(n) && n.name.getText() === "ms" &&
  n.initializer?.getText().startsWith('typeof input["ms"]') === true)[0].initializer
const pendGuard = mcp.guard("ms >= remaining")
assert.equal(flat(pendGuard.thenStatement), "return Effect.sleep(Duration.infinity)", "CodeModeMcp.ts: an overlong sleep must stay pending")
const sleepEnv = {
  'typeof input["ms"] === "number" && Number.isFinite(input["ms"])': B("finite"), 'input["ms"]': R("raw"),
  deadline: R("deadline"), "Date.now()": R("now"), ms: R("ms"), remaining: R("remaining"),
}
prove("code mode sleep: a sleep completes only strictly inside the execution deadline and a malformed duration is no sleep at all", [
  reals("raw deadline now"), bools("finite"),
  def("ms", translate(sleepMs, sleepEnv)),
  def("remaining", translate(mcp.init("remaining"), sleepEnv)),
  def("pends", translate(pendGuard.expression, sleepEnv)),
], "(and (>= now 0.0) (>= deadline 0.0))",
`(and (>= ms 0.0) (>= remaining 0.0)
      (=> (not pends) (< (+ now ms) deadline))
      (=> (>= now deadline) pends)
      (=> (and (or (not finite) (<= raw 0.0)) (< now deadline)) (and (= ms 0.0) (not pends))))`)

const limits = mcp.init("realmLimits")
const limitEnv = { timeoutMs: I("t"), QUICKJS_CPU_MS: translate(mcp.init("QUICKJS_CPU_MS")) }
const [minTimeout, maxTimeout] = ["MIN_EXECUTE_TIMEOUT_MS", "MAX_EXECUTE_TIMEOUT_MS"].map(name => translate(mcp.init(name)).s)
prove("code mode realm: guest CPU time never exceeds the wall budget and a host call outlasts the wall budget by exactly one second", [
  ints("t"),
  def("cpu", translate(property(limits, "timeMs"), limitEnv)),
  def("wall", translate(property(limits, "totalMs"), limitEnv)),
  def("call", translate(property(limits, "callMs"), limitEnv)),
], "(<= " + minTimeout + " t " + maxTimeout + ")",
`(and (<= ${minTimeout} cpu wall) (<= cpu ${limitEnv.QUICKJS_CPU_MS.s}) (= wall t)
      (=> (<= t ${limitEnv.QUICKJS_CPU_MS.s}) (= cpu t))
      (= call (+ wall 1000)) (< wall call))`)

// ---------------------------------------------------------------------------
// 10. Pricing calculator (src/ui/pricing.ts, src/ui/CloudPricing.ts). The page
// clamps the slider and passes the result to `quote`, which clamps again.
// ---------------------------------------------------------------------------
const pricingPage = source("src/ui/pricing.ts")
const pricing = source("src/ui/CloudPricing.ts")
pricingPage.pick("quote(limit, minutes)", n => ts.isCallExpression(n) && n.getText() === "quote(limit, minutes)")
const chargedSeconds = name => {
  const call = pricing.init(name)
  assert(ts.isCallExpression(call) && call.expression.getText() === "cloudForkChargeMicroUsd" && call.arguments.length === 1,
    "CloudPricing.ts: " + name + " must be one charge for a number of seconds")
  return call.arguments[0]
}
assert(pricing.pick("refund", n => ts.isPropertyAssignment(n) && n.name.getText() === "returned")[0].initializer.getText() === "money(held - used)",
  "CloudPricing.ts: the refund must be the hold less the use")
prove("pricing calculator: used time is billed within the selected cap and the page and quote clamps compose to a single clamp", [
  ints("requested limit"),
  def("minutes", translate(pricingPage.init("minutes"), { requested: I("requested"), limit: I("limit") })),
  def("heldSeconds", translate(chargedSeconds("held"), { limitMinutes: I("limit") })),
  def("usedSeconds", translate(chargedSeconds("used"), { limitMinutes: I("limit"), elapsedMinutes: I("minutes") })),
], "(and (>= limit 1) (>= requested 0))",
`(and (= heldSeconds (* limit 60)) (<= 0 usedSeconds heldSeconds)
      (= usedSeconds (* (ite (<= requested limit) requested limit) 60))
      (=> (>= requested limit) (= usedSeconds heldSeconds)))`)

assert.equal(checks.length, 20, "Expected exactly 20 formal proofs")
const results = execFileSync("z3", ["-in"], { input: checks.map(c => c.query).join("\n"), encoding: "utf8" }).trim().split(/\s+/)
assert.equal(results.length, checks.length * 2, results.join(" "))
for (const { name } of checks) {
  assert.equal(results.shift(), "sat", "Empty domain: " + name)
  assert.equal(results.shift(), "unsat", "Counterexample or unknown: " + name)
  console.log("proved", name)
}
