// Proofs of the arithmetic kernels in the viewer. Translate the checked expressions
// from source, failing on unsupported syntax. The solver must also supply a witness
// for every domain, so contradictory preconditions cannot pass as proofs.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import ts from "typescript"

function source(path) {
  const text = readFileSync(new URL("../" + path, import.meta.url), "utf8")
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  assert.equal(file.parseDiagnostics.length, 0)
  const nodes = []
  function walk(n) {
    nodes.push(n)
    ts.forEachChild(n, walk)
  }
  walk(file)
  return {
    init(name, occurrence = 0) {
      const binding = nodes.filter(n => ts.isVariableDeclaration(n) && n.name.getText() === name)[occurrence]
      assert(binding?.initializer, "Missing " + name)
      return binding.initializer
    },
    guard(prefix, count = 1) {
      const matches = nodes.filter(n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix))
      assert.equal(matches.length, count, "Unexpected guard count for " + prefix)
      return matches[0]
    },
  }
}

const ops = new Map(Object.entries({
  "+": "+", "-": "-", "*": "*", "/": "/", "===": "=", "!==": "distinct",
  ">": ">", ">=": ">=", "<": "<", "<=": "<=", "&&": "and", "||": "or",
}))

function translate(node, env) {
  const text = node.getText()
  if (Object.hasOwn(env, text)) return env[text]
  if (ts.isNumericLiteral(node)) return node.text
  const emit = n => translate(n, env)
  if (ts.isParenthesizedExpression(node)) return emit(node.expression)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return "(not " + emit(node.operand) + ")"
  if (ts.isConditionalExpression(node)) return "(ite " + [node.condition, node.whenTrue, node.whenFalse].map(emit).join(" ") + ")"
  if (ts.isBinaryExpression(node)) {
    const op = ops.get(node.operatorToken.getText())
    if (op) return "(" + [op, emit(node.left), emit(node.right)].join(" ") + ")"
  }
  throw new Error("Unmodeled expression: " + text)
}

const checks = []
function prove(name, declarations, domain, claim) {
  checks.push({ name, query: `
(reset)
(set-option :timeout 5000)
${declarations}
(assert ${domain})
(check-sat)
(assert (not ${claim}))
(check-sat)` })
}

const ints = names => names.split(" ").map(n => "(declare-const " + n + " Int)").join("\n")
const ui = source("src/ui/CiLayout.ts")
// Non-empty ranked graph. Every coordinate is integral or half-integral and
// exact at the 2,000-card limit. CSS rounding and SVG rasterization are outside the model.
const geometry = [ints("rows levels d e n m i j"), "(declare-const vertical Bool)"]
const env = { vertical: "vertical", rows: "rows", "layers.length": "levels" }
for (const name of ["width", "height", "dx", "dy", "xMax", "yMax"]) {
  geometry.push("(define-fun " + name + " () Int " + translate(ui.init(name), env) + ")")
  env[name] = name
}
for (const [suffix, depth, size, index] of [["A", "d", "n", "i"], ["B", "e", "m", "j"]]) {
  const local = { ...env, depth, "layer.length": size, index }
  for (const name of ["lane", "x", "y"]) {
    geometry.push("(define-fun " + name + suffix + " () Real " + translate(ui.init(name, 0), local) + ")")
    local[name] = name + suffix
  }
}
const endpoints = { ...env, "from.x": "xA", "from.y": "yA", "to.x": "xB", "to.y": "yB" }
for (const name of ["x", "y", "u", "v"]) {
  geometry.push("(define-fun " + name + " () Real " + translate(ui.init(name, name === "x" || name === "y" ? 1 : 0), endpoints) + ")")
}
const cards = `(and (<= 1 rows 2000) (<= 1 levels 2000)
  (<= 1 n rows) (<= 1 m rows) (<= 0 i) (< i n) (<= 0 j) (< j m)
  (<= 0 d) (< d levels) (<= 0 e) (< e levels) (=> (= d e) (= n m)))`
const geo = (name, domain, claim) => prove(name, geometry.join("\n"), "(and " + cards + " " + domain + ")", claim)
geo("every card fits the graph bounds", "true",
  "(and (<= 0 xA) (<= 0 yA) (<= (+ xA width) xMax) (<= (+ yA height) yMax))")
geo("distinct cards never overlap", "(or (distinct d e) (distinct i j))",
  "(or (<= (+ xA width) xB) (<= (+ xB width) xA) (<= (+ yA height) yB) (<= (+ yB height) yA))")
geo("short ranks have equal margins on both sides", "(and (= d e) (= i 0) (= j (- n 1)) (< n rows))",
  "(ite vertical (= xA (- xMax xB width)) (= yA (- yMax yB height)))")
geo("siblings preserve plan order on the cross axis", "(and (= d e) (< i j))",
  "(ite vertical (and (= yA yB) (< xA xB)) (and (= xA xB) (< yA yB)))")
geo("the canvas is tight on both axes when the final rank is full", "(and (= d (- levels 1)) (= n rows) (= i (- n 1)))",
  "(and (= (+ xA width) xMax) (= (+ yA height) yMax))")
geo("an edge leaves and enters the centers of facing card sides", "(< d e)",
  `(ite vertical
    (and (= (* 2 (- x xA)) width) (= y (+ yA height)) (= (* 2 (- u xB)) width) (= v yB))
    (and (= x (+ xA width)) (= (* 2 (- y yA)) height) (= u xB) (= (* 2 (- v yB)) height)))`)
geo("skipping a rank leaves the full intervening card and both bends clear", "(> e (+ d 1))",
  "(ite vertical (>= (- v y) (+ height 64)) (>= (- u x) (+ width 88)))")

// Arrow keys are encoded clockwise starting at Right. Prove that an
// accepted focus move strictly advances in the requested direction, so
// repeated presses on a fixed graph cannot cycle.
const keys = {
  key: "arrow", '"ArrowRight"': "0", '"ArrowDown"': "1", '"ArrowLeft"': "2", '"ArrowUp"': "3",
  "-1": "(- 1)", dx: "deltaX", dy: "deltaY", across: "cross", distance: "best",
}
const navigation = [ints("arrow"), "(declare-const deltaX Real)", "(declare-const deltaY Real)",
  "(declare-const cross Real)", "(declare-const best Real)"]
for (const [name, type] of [["horizontal", "Bool"], ["sign", "Int"], ["forward", "Real"]]) {
  navigation.push("(define-fun " + name + " () " + type + " " + translate(ui.init(name), keys) + ")")
  keys[name] = name
}
const move = translate(ui.guard("forward >").expression, keys)
prove("accepted arrow moves strictly advance along the intended axis", navigation.join("\n"),
  "(and (<= 0 arrow 3) (>= cross 0) " + move + ")",
  `(and (=> (= arrow 0) (> deltaX 0)) (=> (= arrow 1) (> deltaY 0))
        (=> (= arrow 2) (< deltaX 0)) (=> (= arrow 3) (< deltaY 0)))`)

const journal = source("src/protocol/CiProgress.ts")
const update = journal.guard("needs !== undefined")
const change = update.thenStatement.expression
assert.equal(change.left.getText(), "edges")
assert.equal(change.operatorToken.getText(), "+=")
const args = { "needs !== undefined": "supplied", "needs.length": "fresh", prevEdges: "old" }
const plan = `${ints("total old fresh size")}
(declare-const supplied Bool)
(declare-const present Bool)
(define-fun next () Int (+ total (ite ${translate(update.expression, args)} ${translate(change.right, args)} 0)))
(define-fun reject () Bool ${translate(journal.guard("edges >").expression,
  { edges: "next", "seen.has(label)": "present", "seen.size": "size" })})
(define-fun countAfter () Int (+ size (ite present 0 1)))`
const replan = (name, domain, claim) => prove(name, plan,
  `(and (<= 0 old total 8192) (<= 0 size 2000) (>= fresh 0) (=> present (> size 0))
    (=> (not present) (= old 0)) (=> (= size 0) (= total 0)) ${domain})`, claim)
replan("charged edges equal retained edges plus the effective replacement", "true",
  "(= next (+ (- total old) (ite supplied fresh old)))")
replan("every accepted step preserves both independent resource bounds", "(not reject)",
  "(and (<= 0 next 8192) (<= 1 countAfter 2000))")
replan("a non-growing refresh at capacity is never refused", "(and present (= size 2000) (<= fresh old))", "(not reject)")
replan("replacing dependencies on an existing row can release capacity for a different target",
  "(and present supplied (< fresh old) (= total 8192))", "(and (not reject) (< next 8192) (= countAfter size))")

// Incremental POST with integer headers, active run and an otherwise valid body.
// Solve the ordered early returns up to the body read. A 0 denotes permission
// to read the body, not a successful write (SQLite still performs a CAS).
const view = source("worker/cloud/CiView.ts")
const vars = {
  "request.method": "1", '"POST"': "1", "Number.isSafeInteger(length)": "true",
  "Number.isSafeInteger(offset)": "true", length: "len", offset: "off", currentBytes: "used",
  maxProgressBytes: translate(journal.init("maxProgressBytes"), {}),
  "now()": "clock", "Number(current.updated)": "last",
}
const branches = [
  view.guard("request.method"), view.guard("!Number.isSafeInteger(offset)"),
  view.guard("offset < currentBytes"), view.guard("offset !== currentBytes"),
  view.guard("now() - Number(current.updated)", 2),
]
// The rate guard also exists on the full snapshot path. Only the branch
// before the incremental read participates in this model.
let decision = "0"
let position = view.init("nextBytes").pos
for (const branch of branches.reverse()) {
  assert(branch.pos < position)
  position = branch.pos
  const body = branch.thenStatement
  const ret = ts.isBlock(body) ? body.statements[0] : body
  assert(ts.isReturnStatement(ret) && ret.expression.expression.getText() === "empty")
  const status = translate(ret.expression.arguments[0], {})
  decision = "(ite " + translate(branch.expression, vars) + " " + status + " " + decision + ")"
}
const relay = `${ints("off len used clock last")}
(define-fun decide ((used Int)) Int ${decision})
(define-fun result () Int (decide used))
(define-fun next () Int ${translate(view.init("nextBytes"), vars)})
(define-fun valid () Bool (and (>= off 0) (> len 0) (<= (+ off len) 524288)))
(define-fun ready () Bool (>= (- clock last) 500))`
const upload = (name, domain, claim) => prove(name, relay,
  "(and (<= 0 used 524288) (<= 0 last clock) " + domain + ")", claim)
upload("malformed ranges fail before replay or resync", "(not valid)", "(= result 400)")
upload("acknowledgement without a body read covers only committed bytes", "(= result 204)", "(<= (+ off len) used)")
upload("a lost acknowledgement is replayable even during cooldown", "(and valid (<= (+ off len) used) (not ready))", "(= result 204)")
upload("no partial overlap or forward gap can advance the cursor", "(and valid (> (+ off len) used) (distinct off used))", "(= result 409)")
upload("only a contiguous fresh chunk can be throttled", "(= result 429)", "(and valid (= off used) (not ready))")
upload("every eligible contiguous chunk can proceed at the exact cooldown boundary",
  "(and valid (= off used) (= (- clock last) 500))", "(= result 0)")
upload("an admitted write consumes precisely its advertised bytes within the journal budget",
  "(= result 0)", "(and (= next (+ used len)) (< used next) (<= next 524288))")
upload("an admitted nonempty chunk cannot immediately be admitted a second time",
  "(= result 0)", "(and ready (= (decide next) 204))")

assert.equal(checks.length, 20)
const results = execFileSync("z3", ["-in"], { input: checks.map(c => c.query).join("\n"), encoding: "utf8" }).trim().split(/\s+/)
assert.equal(results.length, checks.length * 2)
for (const { name } of checks) {
  assert.equal(results.shift(), "sat", "Empty domain: " + name)
  assert.equal(results.shift(), "unsat", "Counterexample or unknown: " + name)
  console.log("proved", name)
}
