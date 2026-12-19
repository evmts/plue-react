// Machine-checked Z3 proofs of platform decision and arithmetic kernels across
// canary anti-flap alerting, health/freshness windows, team CI classifier caps,
// AgentCi execution/budget guards, CitC 3-way tree merge, sandbox token
// delegation, storage boundary fencing, and Code Mode timeout clamping.
//
// Every checked expression and branch effect (assignments, status values, alert
// transition labels, merge output selections, conflict reasons, and bound SQLite
// CAS clauses) is parsed directly from production TypeScript AST and translated
// to SMT-LIB2; unsupported syntax or drifted branch effects fail closed. Every
// proof requires both a satisfiable domain witness (`sat`) and an unsatisfiable
// negated claim (`unsat`).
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
    text,
    init: (name, occurrence = 0, count = 1) =>
      pick("const " + name, n => ts.isVariableDeclaration(n) && n.name.getText() === name, count)[occurrence].initializer,
    guard: (prefix, occurrence = 0, count = 1) =>
      pick("if " + prefix, n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix), count)[occurrence],
    assign: (target, op = "=", count = 1, occurrence = 0) =>
      pick(target + " " + op, n => ts.isBinaryExpression(n) &&
        n.operatorToken.getText() === op && n.left.getText() === target, count)[occurrence].right,
    pick,
  }
}

const ops = new Map(Object.entries({
  "+": "+", "-": "-", "*": "*", "===": "=", "!==": "distinct",
  ">": ">", ">=": ">=", "<": "<", "<=": "<=", "&&": "and", "||": "or",
}))

function literal(node) {
  const value = Number(node.text.replaceAll("_", ""))
  assert(Number.isSafeInteger(value) && value >= 0, "Unmodeled literal: " + node.getText())
  return String(value)
}

function translate(node, env = {}) {
  const text = node.getText()
  if (Object.hasOwn(env, text)) return env[text]
  const emit = n => translate(n, env)
  if (ts.isNumericLiteral(node)) return literal(node)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return "true"
  if (node.kind === ts.SyntaxKind.FalseKeyword) return "false"
  if (ts.isParenthesizedExpression(node)) return emit(node.expression)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
    return "(not " + emit(node.operand) + ")"
  }
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
    return "(- " + emit(node.operand) + ")"
  }
  if (ts.isConditionalExpression(node)) {
    return "(ite " + [node.condition, node.whenTrue, node.whenFalse].map(emit).join(" ") + ")"
  }
  if (ts.isBinaryExpression(node)) {
    const op = ops.get(node.operatorToken.getText())
    if (op) return "(" + [op, emit(node.left), emit(node.right)].join(" ") + ")"
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText()
    if ((callee === "Math.max" || callee === "Math.min") && node.arguments.length === 2) {
      const [a, b] = node.arguments.map(emit)
      return "(ite (" + (callee === "Math.max" ? ">=" : "<=") + " " + a + " " + b + ") " + a + " " + b + ")"
    }
    if ((callee === "Math.floor" || callee === "Math.ceil") && node.arguments.length === 1) {
      let arg = node.arguments[0]
      while (ts.isParenthesizedExpression(arg)) arg = arg.expression
      if (
        ts.isBinaryExpression(arg) &&
        arg.operatorToken.getText() === "/" &&
        ts.isNumericLiteral(arg.right) &&
        literal(arg.right) !== "0"
      ) {
        const quotient = n => "(div " + n + " " + literal(arg.right) + ")"
        return callee === "Math.floor" ? quotient(emit(arg.left)) : "(- " + quotient("(- " + emit(arg.left) + ")") + ")"
      }
      if (callee === "Math.floor") return "(to_int " + emit(arg) + ")"
    }
    if (callee === "Math.trunc" && node.arguments.length === 1) {
      const a = emit(node.arguments[0])
      return "(ite (>= " + a + " 0.0) (to_int " + a + ") (- (to_int (- " + a + "))))"
    }
  }
  throw new Error("Unmodeled expression: " + text)
}

function asBlockStatements(stmt, label) {
  assert(stmt && ts.isBlock(stmt), label + ": expected block statement")
  return stmt.statements
}

function expectVarInit(stmt, name, label) {
  assert(ts.isVariableStatement(stmt) && stmt.declarationList.declarations.length === 1, label + ": expected var " + name)
  const decl = stmt.declarationList.declarations[0]
  assert.equal(decl.name.getText(), name, label + ": expected var " + name)
  assert(decl.initializer, label + ": missing initializer for " + name)
  return decl.initializer
}

function expectAssignRhs(stmt, lhs, label) {
  assert(ts.isExpressionStatement(stmt) && ts.isBinaryExpression(stmt.expression), label + ": expected assignment to " + lhs)
  assert.equal(stmt.expression.operatorToken.getText(), "=", label + ": expected '=' on " + lhs)
  assert.equal(stmt.expression.left.getText(), lhs, label + ": expected assignment target " + lhs)
  return stmt.expression.right
}

function expectObjectProp(obj, propName, label) {
  assert(ts.isObjectLiteralExpression(obj), label + ": expected object literal")
  for (const prop of obj.properties) {
    if (ts.isPropertyAssignment(prop) && prop.name.getText() === propName) return prop.initializer
    if (ts.isShorthandPropertyAssignment(prop) && prop.name.getText() === propName) return prop.name
  }
  throw new Error(label + ": missing property " + propName)
}

const checks = []
function prove(name, declarations, domain, claim) {
  checks.push({
    name,
    query: `
(reset)
(set-option :timeout 5000)
${declarations}
(assert ${domain})
(check-sat)
(assert (not ${claim}))
(check-sat)`,
  })
}

const ints = names => names.split(" ").map(n => "(declare-const " + n + " Int)").join("\n")
const reals = names => names.split(" ").map(n => "(declare-const " + n + " Real)").join("\n")
const bools = names => names.split(" ").map(n => "(declare-const " + n + " Bool)").join("\n")
const group = (declarations, base) => (name, domain, claim) =>
  prove(name, declarations.join("\n"), "(and " + base + " " + domain + ")", claim)

// ---------------------------------------------------------------------------
// 1. Canary anti-flap state machine (src/canary/state.ts) — 6 proofs
// Status encoding: 0 = healthy, 1 = suspect, 2 = failing.
// Transition encoding: 0 = none, 1 = green_to_red, 2 = repeat_red, 3 = red_to_green.
// Every branch guard, status assignment, alert-state assignment, and pushed
// transition kind label is extracted directly from stepProbe's AST.
// ---------------------------------------------------------------------------
const canaryState = source("src/canary/state.ts")
const canaryEnv = {
  "cfg.failThreshold": "failCfg",
  "cfg.recoverThreshold": "recCfg",
  "cfg.repeatAlertAfterMs": "repeatMs",
  "prev.consecutiveFailures": "prevFail",
  "prev.consecutiveSuccesses": "prevSucc",
  "prev.lastAlertedState": "prevAlert",
  "prev.lastAlertedAt": "lastAlertAt",
  nowMs: "nowMs",
  failThreshold: "failT",
  recoverThreshold: "recT",
  consecutiveFailures: "failNext",
  consecutiveSuccesses: "succNext",
  reachedFailing: "reached",
  '"healthy"': "0",
  '"suspect"': "1",
  '"failing"': "2",
  '"green_to_red"': "1",
  '"repeat_red"': "2",
  '"red_to_green"': "3",
}

const expectTransitionPushKind = (stmt, label) => {
  assert(ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression), label + ": expected transitions.push")
  assert.equal(stmt.expression.expression.getText(), "transitions.push", label + ": expected transitions.push")
  assert.equal(stmt.expression.arguments.length, 1, label + ": expected 1 push arg")
  return translate(expectObjectProp(stmt.expression.arguments[0], "kind", label), canaryEnv)
}

const expectNextStateSave = (stmt, label) => {
  assert(ts.isExpressionStatement(stmt) && ts.isCallExpression(stmt.expression), label + ": expected nextStates.set")
  assert.equal(stmt.expression.expression.getText(), "nextStates.set", label + ": expected nextStates.set")
  assert.equal(stmt.expression.arguments.length, 2, label + ": expected 2 args to nextStates.set")
  const obj = stmt.expression.arguments[1]
  assert.equal(expectObjectProp(obj, "status", label).getText(), "nextStatus", label + ": status binding")
  assert.equal(expectObjectProp(obj, "lastAlertedState", label).getText(), "lastAlertedState", label + ": alert binding")
  assert.equal(expectObjectProp(obj, "lastAlertedAt", label).getText(), "lastAlertedAt", label + ": alertAt binding")
}

const failTExpr = translate(canaryState.init("failThreshold"), canaryEnv)
const recTExpr = translate(canaryState.init("recoverThreshold"), canaryEnv)

const stepProbeFn = canaryState.init("stepProbe")
assert(ts.isArrowFunction(stepProbeFn), "state.ts: stepProbe must be arrow function")
const stepStmts = asBlockStatements(stepProbeFn.body, "stepProbe")
assert.equal(stepStmts.length, 10, "stepProbe: unexpected top-level statement count")

// Failure branch: if (!probe.ok) { ... return }
const failBranch = stepStmts[1]
assert(ts.isIfStatement(failBranch) && failBranch.expression.getText() === "!probe.ok" && !failBranch.elseStatement,
  "stepProbe: expected if (!probe.ok) early-return branch")
const failStmts = asBlockStatements(failBranch.thenStatement, "stepProbe.fail")
assert.equal(failStmts.length, 10, "stepProbe.fail: unexpected statement count")
const failNextExpr = translate(expectVarInit(failStmts[0], "consecutiveFailures", "fail"), canaryEnv)
assert.equal(expectVarInit(failStmts[1], "consecutiveSuccesses", "fail").getText(), "0")
const reachedExpr = translate(expectVarInit(failStmts[2], "reachedFailing", "fail"), canaryEnv)
const failStatusExpr = translate(expectVarInit(failStmts[3], "nextStatus", "fail"), canaryEnv)
assert.equal(expectVarInit(failStmts[4], "lastAlertedState", "fail").getText(), "prev.lastAlertedState")
assert.equal(expectVarInit(failStmts[5], "lastAlertedAt", "fail").getText(), "prev.lastAlertedAt")

const reachedIf = failStmts[7]
assert(ts.isIfStatement(reachedIf) && reachedIf.expression.getText() === "reachedFailing" && !reachedIf.elseStatement,
  "stepProbe.fail: expected if (reachedFailing)")
const reachedStmts = asBlockStatements(reachedIf.thenStatement, "stepProbe.reachedFailing")
assert.equal(reachedStmts.length, 1, "stepProbe.reachedFailing: expected single alert dispatch if")
const innerFailIf = reachedStmts[0]
assert(ts.isIfStatement(innerFailIf), "stepProbe.reachedFailing: expected inner if")
const greenToRedCond = translate(innerFailIf.expression, canaryEnv)
const g2rStmts = asBlockStatements(innerFailIf.thenStatement, "stepProbe.greenToRed")
assert.equal(g2rStmts.length, 3, "stepProbe.greenToRed: expected exact 3 statements")
const g2rAlertExpr = translate(expectAssignRhs(g2rStmts[0], "lastAlertedState", "greenToRed"), canaryEnv)
assert.equal(expectAssignRhs(g2rStmts[1], "lastAlertedAt", "greenToRed").getText(), "nowMs")
const g2rTransExpr = expectTransitionPushKind(g2rStmts[2], "greenToRed")

assert(innerFailIf.elseStatement && ts.isIfStatement(innerFailIf.elseStatement) && !innerFailIf.elseStatement.elseStatement,
  "stepProbe.reachedFailing: expected else-if repeatAlert branch with no trailing else")
const repeatIf = innerFailIf.elseStatement
const repeatRedCond = translate(repeatIf.expression, canaryEnv)
const repeatStmts = asBlockStatements(repeatIf.thenStatement, "stepProbe.repeatRed")
assert.equal(repeatStmts.length, 2, "stepProbe.repeatRed: expected exact 2 statements (no lastAlertedState change)")
assert.equal(expectAssignRhs(repeatStmts[0], "lastAlertedAt", "repeatRed").getText(), "nowMs")
const repeatTransExpr = expectTransitionPushKind(repeatStmts[1], "repeatRed")
expectNextStateSave(failStmts[8], "stepProbe.fail")
assert(ts.isReturnStatement(failStmts[9]) && failStmts[9].expression === undefined, "stepProbe.fail: expected bare return")

// Success path after early return
assert.equal(expectVarInit(stepStmts[2], "consecutiveFailures", "succ").getText(), "0")
const succNextExpr = translate(expectVarInit(stepStmts[3], "consecutiveSuccesses", "succ"), canaryEnv)
const succInitStatusExpr = translate(expectVarInit(stepStmts[4], "nextStatus", "succ"), canaryEnv)
assert.equal(expectVarInit(stepStmts[5], "lastAlertedState", "succ").getText(), "prev.lastAlertedState")
assert.equal(expectVarInit(stepStmts[6], "lastAlertedAt", "succ").getText(), "prev.lastAlertedAt")

const succOuterIf = stepStmts[7]
assert(ts.isIfStatement(succOuterIf) && !succOuterIf.elseStatement, "stepProbe.succ: expected if (was failing)")
const wasAlertedFailing = translate(succOuterIf.expression, canaryEnv)
const succOuterStmts = asBlockStatements(succOuterIf.thenStatement, "stepProbe.succOuter")
assert.equal(succOuterStmts.length, 1, "stepProbe.succOuter: expected single recovery if/else")
const succInnerIf = succOuterStmts[0]
assert(ts.isIfStatement(succInnerIf) && succInnerIf.elseStatement, "stepProbe.succInner: expected if/else")
const recoveredCond = translate(succInnerIf.expression, canaryEnv)

const recStmts = asBlockStatements(succInnerIf.thenStatement, "stepProbe.recovered")
assert.equal(recStmts.length, 4, "stepProbe.recovered: expected exact 4 statements")
const recStatusExpr = translate(expectAssignRhs(recStmts[0], "nextStatus", "recovered"), canaryEnv)
const recAlertExpr = translate(expectAssignRhs(recStmts[1], "lastAlertedState", "recovered"), canaryEnv)
assert.equal(expectAssignRhs(recStmts[2], "lastAlertedAt", "recovered").getText(), "nowMs")
const recTransExpr = expectTransitionPushKind(recStmts[3], "recovered")

const holdFailStmts = asBlockStatements(succInnerIf.elseStatement, "stepProbe.holdFailing")
assert.equal(holdFailStmts.length, 1, "stepProbe.holdFailing: expected exact 1 statement (status only)")
const holdFailStatusExpr = translate(expectAssignRhs(holdFailStmts[0], "nextStatus", "holdFailing"), canaryEnv)
expectNextStateSave(stepStmts[9], "stepProbe.succ")

const canaryDecls = [
  ints("failCfg recCfg repeatMs prevFail prevSucc prevStatus prevAlert lastAlertAt nowMs"),
  bools("ok"),
  `(define-fun failT () Int ${failTExpr})`,
  `(define-fun recT () Int ${recTExpr})`,
  `(define-fun failNext () Int ${failNextExpr})`,
  `(define-fun succNext () Int ${succNextExpr})`,
  `(define-fun reached () Bool ${reachedExpr})`,
  `(define-fun statusAfter () Int (ite ok (ite ${wasAlertedFailing} (ite ${recoveredCond} ${recStatusExpr} ${holdFailStatusExpr}) ${succInitStatusExpr}) ${failStatusExpr}))`,
  `(define-fun alertAfter () Int (ite ok (ite (and ${wasAlertedFailing} ${recoveredCond}) ${recAlertExpr} prevAlert) (ite (and reached ${greenToRedCond}) ${g2rAlertExpr} prevAlert)))`,
  `(define-fun transition () Int (ite ok (ite (and ${wasAlertedFailing} ${recoveredCond}) ${recTransExpr} 0) (ite reached (ite ${greenToRedCond} ${g2rTransExpr} (ite ${repeatRedCond} ${repeatTransExpr} 0)) 0)))`,
]
const canary = group(
  canaryDecls,
  "(and (>= failCfg 0) (>= recCfg 0) (>= repeatMs 0) (>= prevFail 0) (>= prevSucc 0) (>= lastAlertAt 0) (<= lastAlertAt nowMs) (<= 0 prevStatus 2) (or (= prevAlert 0) (= prevAlert 2)))",
)
canary(
  "canary: a single failure under failThreshold >= 2 enters suspect without alerting",
  "(and (not ok) (= prevFail 0) (= prevAlert 0) (>= failCfg 2))",
  "(and (= statusAfter 1) (= alertAfter 0) (= transition 0))",
)
canary(
  "canary: reaching exact failThreshold from non-alerted transitions to failing with green_to_red",
  "(and (not ok) (= prevAlert 0) (= (+ prevFail 1) failT))",
  "(and (= statusAfter 2) (= alertAfter 2) (= transition 1))",
)
canary(
  "canary: repeat_red fires while alerted iff repeatAlertAfterMs > 0 and cooldown elapsed",
  "(and (not ok) (= prevAlert 2) (>= (+ prevFail 1) failT))",
  "(= (= transition 2) (and (> repeatMs 0) (>= (- nowMs lastAlertAt) repeatMs)))",
)
canary(
  "canary: recovery requires recoverThreshold consecutive passes; fewer stay failing silently",
  "(and ok (= prevAlert 2))",
  `(and (=> (< succNext recT) (and (= statusAfter 2) (= alertAfter 2) (= transition 0)))
        (=> (>= succNext recT) (and (= statusAfter 0) (= alertAfter 0) (= transition 3))))`,
)
canary(
  "canary: passing tick from a never-alerted probe clears suspect to healthy without recovery alert",
  "(and ok (= prevAlert 0))",
  "(and (= statusAfter 0) (= alertAfter 0) (= transition 0))",
)
canary(
  "canary: alert transitions are strictly partitioned and only green_to_red or red_to_green changes alerted state",
  "true",
  `(and (<= 0 transition 3) (<= 0 statusAfter 2) (or (= alertAfter 0) (= alertAfter 2))
        (=> (= transition 1) (and (not ok) (= prevAlert 0) (= alertAfter 2) (= statusAfter 2)))
        (=> (= transition 2) (and (not ok) (= prevAlert 2) (= alertAfter 2) (= statusAfter 2)))
        (=> (= transition 3) (and ok (= prevAlert 2) (= alertAfter 0) (= statusAfter 0)))
        (=> (distinct alertAfter prevAlert) (or (= transition 1) (= transition 3))))`,
)

// ---------------------------------------------------------------------------
// 2. Canary /healthz, /status freshness & /history limit clamp (worker/CanaryCore.ts + src/canary/state.ts) — 3 proofs
// ---------------------------------------------------------------------------
const canaryCore = source("worker/CanaryCore.ts")
const healthAgeInit = canaryCore.init("age", 0, 2)
assert(ts.isConditionalExpression(healthAgeInit), "CanaryCore.ts: /healthz age must be conditional")
const statusAgeInit = canaryCore.init("age", 1, 2)
const ageEnv = { "Date.now()": "now", "latest.timestampMs": "ts" }
const healthAgeExpr = translate(healthAgeInit.whenTrue, ageEnv)
const statusAgeExpr = translate(statusAgeInit, ageEnv)
assert.equal(healthAgeExpr, statusAgeExpr, "CanaryCore.ts: /healthz and /status age expressions must match")

const healthEnv = {
  "Number.isSafeInteger(latest?.timestampMs)": "hasTs",
  age: healthAgeExpr,
}
const healthStatusExpr = translate(canaryCore.init("status"), healthEnv)
const statusFreshExpr = translate(canaryCore.init("fresh"), healthEnv)
const healthGroup = group(
  [
    ints("now ts"),
    bools("hasTs"),
    `(define-fun healthzStatus () Int ${healthStatusExpr})`,
    `(define-fun statusFresh () Bool ${statusFreshExpr})`,
  ],
  "(>= now 0)",
)
healthGroup(
  "canary worker: /healthz returns 200 iff timestamp is present, non-future, and strictly under 7 minutes old",
  "true",
  `(= (= healthzStatus 200) (and hasTs (<= ts now) (< (- now ts) 420000)))`,
)
healthGroup(
  "canary worker: /healthz 200 readiness and /status current-evidence freshness always agree",
  "true",
  "(= (= healthzStatus 200) statusFresh)",
)

const historyLimitExpr = translate(canaryCore.init("limit"), {
  "Number.isFinite(limitParam)": "finite",
  limitParam: "x",
})
const storeBounded0 = canaryState.init("bounded", 0, 2)
const storeBounded1 = canaryState.init("bounded", 1, 2)
assert.equal(storeBounded0.getText(), storeBounded1.getText(), "state.ts: listRuns and listAlerts limit clamps must match")
const storeBoundedExpr = translate(storeBounded0, { "Math.floor(limit)": "n" })
const historyGroup = group(
  [
    reals("x"),
    bools("finite"),
    `(define-fun parsed () Int ${historyLimitExpr})`,
    `(define-fun bounded ((n Int)) Int ${storeBoundedExpr})`,
    "(define-fun effective () Int (bounded parsed))",
  ],
  "true",
)
historyGroup(
  "canary worker: /history limit composed with SQLite store clamp stays within 1..200 and defaults non-positive to 50",
  "true",
  `(and (<= 1 effective 200)
        (=> (or (not finite) (<= x 0.0)) (= effective 50))
        (=> (and finite (>= x 200.0)) (= effective 200)))`,
)

// ---------------------------------------------------------------------------
// 3. Team failure classifier mass-failure guard & hint byte budget (worker/cloud/TeamClassifier.ts) — 2 proofs
// ---------------------------------------------------------------------------
const classifier = source("worker/cloud/TeamClassifier.ts")
const massGuard = classifier.guard("seen.size === 0")
assert(ts.isReturnStatement(massGuard.thenStatement) && massGuard.thenStatement.expression === undefined,
  "TeamClassifier.ts: mass-failure guard must return immediately")
const massFailureExpr = translate(massGuard.expression, {
  "seen.size": "seen",
  failures: "failures",
})
const massGroup = group(
  [
    ints("seen failures"),
    `(define-fun suppressed () Bool ${massFailureExpr})`,
  ],
  "(and (>= seen 0) (<= 0 failures seen))",
)
massGroup(
  "classifier: mass-failure guard suppresses >50% failure batches of size >= 4 while admitting <= 3 or exact 50%",
  "true",
  `(and (=> (= seen 0) suppressed)
        (=> (and (<= 1 seen 3)) (not suppressed))
        (=> (and (>= seen 4) (= (* failures 2) seen)) (not suppressed))
        (=> (and (>= seen 4) (> (* failures 2) seen)) suppressed))`,
)

const maxHintChars = translate(classifier.init("MAX_HINT_CHARS"), {})
const hintStopGuard = classifier.guard("size > MAX_HINT_CHARS")
assert(ts.isBreakStatement(hintStopGuard.thenStatement) && !hintStopGuard.elseStatement,
  "TeamClassifier.ts: MAX_HINT_CHARS guard must break loop")
const hintLoopStmts = asBlockStatements(hintStopGuard.parent, "TeamClassifier.hintLoop")
assert.equal(hintLoopStmts.length, 3, "TeamClassifier.hintLoop: expected exact 3 statements")
assert.equal(hintLoopStmts[1], hintStopGuard, "TeamClassifier.hintLoop: guard must precede push")
assert.equal(hintLoopStmts[2].getText(), "hints.push(label)", "TeamClassifier.hintLoop: push must follow guard")
const hintNextSize = translate(classifier.assign("size", "+="), { "label.length": "labelLen" })
const hintStopExpr = translate(hintStopGuard.expression, {
  size: "(+ cur " + hintNextSize + ")",
  MAX_HINT_CHARS: maxHintChars,
})
const hintGroup = group(
  [
    ints("cur labelLen"),
    `(define-fun nextSize () Int (+ cur ${hintNextSize}))`,
    `(define-fun stop () Bool ${hintStopExpr})`,
    "(define-fun kept () Int (ite stop cur nextSize))",
  ],
  "(and (<= 0 cur 12000) (<= 1 labelLen 160))",
)
hintGroup(
  "classifier: hint serialization never exceeds MAX_HINT_CHARS and admits every label that fits",
  "true",
  "(and (<= 0 kept 12000) (= (not stop) (<= (+ cur labelLen 1) 12000)) (=> (not stop) (> kept cur)))",
)

// ---------------------------------------------------------------------------
// 4. Storage boundary fencing decision (worker/BoxStorageScope.ts) — 1 proof
// 0 = ready, 1 = initialize, 2 = migration-required.
// ---------------------------------------------------------------------------
const storageScope = source("worker/BoxStorageScope.ts")
const boundaryBody = storageScope.init("storageBoundaryDecision").body
const boundaryExpr = translate(boundaryBody, {
  "previous === storageBoundaryKey(binding)": "matches",
  running: "running",
  '"ready"': "0",
  '"initialize"': "1",
  '"migration-required"': "2",
})
const boundaryGroup = group(
  [
    bools("matches running"),
    `(define-fun decision () Int ${boundaryExpr})`,
  ],
  "true",
)
boundaryGroup(
  "storage boundary: running mismatched containers require migration and never initialize; matching containers are ready",
  "true",
  `(and (= (= decision 0) matches)
        (= (= decision 2) (and (not matches) running))
        (= (= decision 1) (and (not matches) (not running)))
        (=> running (distinct decision 1)))`,
)

// ---------------------------------------------------------------------------
// 5. AgentCi execution window & atomic SQLite budget CAS (worker/cloud/AgentCi.ts) — 3 proofs
// ---------------------------------------------------------------------------
const agentCi = source("worker/cloud/AgentCi.ts")
const ciEnv = {
  "fork.started": "forkStart",
  "fork.seconds": "forkSecs",
  "windowEndsAt ?? Infinity": "winEnd",
  stop: "stopAt",
  start: "now",
  seconds: "secs",
}
const ciStopExpr = translate(agentCi.init("stop"), ciEnv)
const ciSecondsExpr = translate(agentCi.init("seconds"), ciEnv)
const ciRejectGuard = agentCi.guard("seconds < 10")
assert(ciRejectGuard.thenStatement.getText().includes("Effect.fail("), "AgentCi.ts: seconds < 10 guard must fail")
const ciRejectExpr = translate(ciRejectGuard.expression, ciEnv)
const ciDeadlineExpr = translate(agentCi.init("deadline"), ciEnv)
const ciGroup = group(
  [
    ints("forkStart forkSecs winEnd now"),
    `(define-fun stopAt () Int ${ciStopExpr})`,
    `(define-fun secs () Int ${ciSecondsExpr})`,
    `(define-fun rejected () Bool ${ciRejectExpr})`,
    `(define-fun deadline () Int ${ciDeadlineExpr})`,
  ],
  "(and (>= forkStart 0) (> forkSecs 0) (>= winEnd forkStart) (>= now forkStart))",
)
ciGroup(
  "agent ci: every admitted execution runs 10..900s and its deadline never exceeds stop",
  "(not rejected)",
  "(and (<= 10 secs 900) (<= deadline stopAt) (< now deadline))",
)
ciGroup(
  "agent ci: fewer than 25 seconds remaining before stop is always rejected before reservation",
  "(< (- stopAt now) 25000)",
  "rejected",
)

// Parse the exact SQLite UPDATE CAS call and its bound arguments from AST.
const heldInit = agentCi.init("held")
assert(ts.isCallExpression(heldInit) && heldInit.expression.getText() === "sql.exec" && heldInit.arguments.length === 7,
  "AgentCi.ts: expected 7-argument sql.exec budget CAS")
const sqlArg = heldInit.arguments[0]
assert(ts.isNoSubstitutionTemplateLiteral(sqlArg), "AgentCi.ts: expected static SQL template for budget CAS")
const sqlNorm = sqlArg.text.replaceAll(/\s+/g, " ").trim()
const sqlMatch = /^UPDATE sh_ci_budget SET reserved=reserved([+-])\? WHERE funding=\? AND scope=\? AND expires=\? AND budget=\? AND reserved(<=|<|>=|>)budget([+-])\? RETURNING reserved$/.exec(sqlNorm)
assert(sqlMatch, "AgentCi.ts: unexpected budget CAS SQL: " + sqlNorm)
const [, sqlSetOp, sqlCmpOp, sqlRhsOp] = sqlMatch
const boundVars = heldInit.arguments.slice(1).map(a => a.getText())
assert.deepEqual(boundVars, ["cost", "grant.fundingId", "scope", "budgetExpires", "budget", "cost"],
  "AgentCi.ts: unexpected SQLite budget CAS bind parameters")
const heldFailGuard = agentCi.guard("!held.toArray().length")
assert(heldInit.pos < heldFailGuard.pos && heldFailGuard.thenStatement.getText().trim() === "return false",
  "AgentCi.ts: missing fail-closed return false after budget CAS")

const budgetGroup = group(
  [
    ints("reserved budget cost"),
    `(define-fun admitted () Bool (${sqlCmpOp} reserved (${sqlRhsOp} budget ${boundVars[5]})))`,
    `(define-fun nextReserved () Int (ite admitted (${sqlSetOp} reserved ${boundVars[0]}) reserved))`,
  ],
  "(and (<= 0 reserved budget) (> cost 0))",
)
budgetGroup(
  "agent ci: atomic SQLite budget guard prevents overspend and strictly advances reserved when admitted",
  "true",
  `(and (<= 0 nextReserved budget)
        (= admitted (<= (+ reserved cost) budget))
        (=> admitted (> nextReserved reserved))
        (=> (not admitted) (= nextReserved reserved)))`,
)

// ---------------------------------------------------------------------------
// 6. CitC 3-way tree merge decision kernel (worker/citc/Merge.ts) — 3 proofs
// Result code: 0 = clean, 1 = add-add, 2 = modify-delete, 3 = type-conflict, 4 = modify-modify.
// Every clean-merge guard + selected output variable and every conflict branch
// guard + reason string literal is parsed directly from the sortedPaths loop AST.
// ---------------------------------------------------------------------------
const mergeSrc = source("worker/citc/Merge.ts")
const mergeLoops = mergeSrc.pick("for-of sortedPaths", n => ts.isForOfStatement(n) && n.expression.getText() === "sortedPaths")
const mergeStmts = asBlockStatements(mergeLoops[0].statement, "Merge.ts: sortedPaths loop")
assert.equal(mergeStmts.length, 7, "Merge.ts: unexpected statement count in sortedPaths loop")
assert.equal(expectVarInit(mergeStmts[0], "b", "Merge").getText(), "baseMap.get(path)")
assert.equal(expectVarInit(mergeStmts[1], "o", "Merge").getText(), "oursMap.get(path)")
assert.equal(expectVarInit(mergeStmts[2], "t", "Merge").getText(), "theirsMap.get(path)")

const mergeEnv = {
  "entriesEqual(o, t)": "(eq oP oK oH tP tK tH)",
  "entriesEqual(b, o)": "(eq bP bK bH oP oK oH)",
  "entriesEqual(b, t)": "(eq bP bK bH tP tK tH)",
  "b === undefined": "(not bP)",
  "o === undefined": "(not oP)",
  "t === undefined": "(not tP)",
  "o.kind !== t.kind": "(distinct oK tK)",
}

const cleanBranches = [mergeStmts[3], mergeStmts[4], mergeStmts[5]].map((stmt, idx) => {
  assert(ts.isIfStatement(stmt) && !stmt.elseStatement, "Merge.ts: clean branch " + idx + " must be bare if")
  const body = asBlockStatements(stmt.thenStatement, "Merge.ts: clean branch " + idx)
  assert.equal(body.length, 2, "Merge.ts: clean branch " + idx + " must set mergedMap and continue")
  assert(ts.isContinueStatement(body[1]), "Merge.ts: clean branch " + idx + " must end with continue")
  const setIf = body[0]
  assert(ts.isIfStatement(setIf) && !setIf.elseStatement, "Merge.ts: clean branch " + idx + " inner guard")
  const condMatch = /^([ot]) !== undefined$/.exec(setIf.expression.getText())
  assert(condMatch, "Merge.ts: unexpected clean-merge guard: " + setIf.expression.getText())
  const chosen = condMatch[1]
  assert(ts.isExpressionStatement(setIf.thenStatement) && ts.isCallExpression(setIf.thenStatement.expression),
    "Merge.ts: expected mergedMap.set call")
  const setCall = setIf.thenStatement.expression
  assert.equal(setCall.expression.getText(), "mergedMap.set")
  assert.equal(setCall.arguments.length, 2)
  assert.equal(setCall.arguments[0].getText(), "path")
  assert.equal(setCall.arguments[1].getText(), chosen, "Merge.ts: mergedMap.set arg must match checked variable")
  return { cond: translate(stmt.expression, mergeEnv), chosen }
})

const reasonCodes = new Map(Object.entries({
  '"add-add"': "1",
  '"modify-delete"': "2",
  '"type-conflict"': "3",
  '"modify-modify"': "4",
}))

function parseConflictBranch(stmt) {
  if (ts.isIfStatement(stmt)) {
    const cond = translate(stmt.expression, mergeEnv)
    const whenTrue = parseConflictLeaf(stmt.thenStatement)
    assert(stmt.elseStatement, "Merge.ts: conflict if-chain must be total")
    const whenFalse = parseConflictBranch(stmt.elseStatement)
    return `(ite ${cond} ${whenTrue} ${whenFalse})`
  }
  return parseConflictLeaf(stmt)
}

function parseConflictLeaf(stmt) {
  const body = asBlockStatements(stmt, "Merge.ts: conflict branch")
  assert.equal(body.length, 1, "Merge.ts: conflict branch must have single push")
  const pushStmt = body[0]
  assert(ts.isExpressionStatement(pushStmt) && ts.isCallExpression(pushStmt.expression), "Merge.ts: expected conflicts.push")
  assert.equal(pushStmt.expression.expression.getText(), "conflicts.push")
  assert.equal(pushStmt.expression.arguments.length, 1)
  const obj = pushStmt.expression.arguments[0]
  assert.equal(expectObjectProp(obj, "path", "Merge.conflict").getText(), "path")
  assert.equal(expectObjectProp(obj, "ours", "Merge.conflict").getText(), "o")
  assert.equal(expectObjectProp(obj, "theirs", "Merge.conflict").getText(), "t")
  const reasonText = expectObjectProp(obj, "reason", "Merge.conflict").getText()
  const code = reasonCodes.get(reasonText)
  assert(code !== undefined, "Merge.ts: unmodeled conflict reason " + reasonText)
  return code
}

const conflictCodeExpr = parseConflictBranch(mergeStmts[6])
const mergeFailGuard = mergeSrc.guard("conflicts.length > 0")
assert(mergeFailGuard.thenStatement.getText().replaceAll(/\s+/g, " ").includes("return { ok: false, merged: [], conflicts }"),
  "Merge.ts: conflicts.length > 0 must fail closed with empty merged array")

const fullCodeExpr = cleanBranches.reduceRight((acc, br) => `(ite ${br.cond} 0 ${acc})`, conflictCodeExpr)
const cleanOutExpr = field =>
  `(ite ${cleanBranches[0].cond} ${cleanBranches[0].chosen}${field} (ite ${cleanBranches[1].cond} ${cleanBranches[1].chosen}${field} ${cleanBranches[2].chosen}${field}))`

const mergeDecls = [
  bools("bP oP tP"),
  ints("bK bH oK oH tK tH"),
  "(define-fun eq ((p1 Bool) (k1 Int) (h1 Int) (p2 Bool) (k2 Int) (h2 Int)) Bool (and (= p1 p2) (= k1 k2) (= h1 h2)))",
  `(define-fun code ((bP Bool) (bK Int) (bH Int) (oP Bool) (oK Int) (oH Int) (tP Bool) (tK Int) (tH Int)) Int ${fullCodeExpr})`,
  `(define-fun outP ((bP Bool) (bK Int) (bH Int) (oP Bool) (oK Int) (oH Int) (tP Bool) (tK Int) (tH Int)) Bool ${cleanOutExpr("P")})`,
  `(define-fun outK ((bP Bool) (bK Int) (bH Int) (oP Bool) (oK Int) (oH Int) (tP Bool) (tK Int) (tH Int)) Int ${cleanOutExpr("K")})`,
  `(define-fun outH ((bP Bool) (bK Int) (bH Int) (oP Bool) (oK Int) (oH Int) (tP Bool) (tK Int) (tH Int)) Int ${cleanOutExpr("H")})`,
]
const validEntry = (p, k, h) => `(ite ${p} (and (<= 1 ${k} 3) (>= ${h} 0)) (and (= ${k} 0) (= ${h} 0)))`
const mergeGroup = group(
  mergeDecls,
  `(and ${validEntry("bP", "bK", "bH")} ${validEntry("oP", "oK", "oH")} ${validEntry("tP", "tK", "tH")})`,
)
mergeGroup(
  "citc merge: conflict classification and clean output are symmetric in (ours, theirs)",
  "true",
  `(and (= (code bP bK bH oP oK oH tP tK tH) (code bP bK bH tP tK tH oP oK oH))
        (=> (= (code bP bK bH oP oK oH tP tK tH) 0)
            (eq (outP bP bK bH oP oK oH tP tK tH) (outK bP bK bH oP oK oH tP tK tH) (outH bP bK bH oP oK oH tP tK tH)
                (outP bP bK bH tP tK tH oP oK oH) (outK bP bK bH tP tK tH oP oK oH) (outH bP bK bH tP tK tH oP oK oH))))`,
)
mergeGroup(
  "citc merge: conservative identity holds when either side matches base or both sides match",
  "true",
  `(and (=> (eq bP bK bH oP oK oH) (and (= (code bP bK bH oP oK oH tP tK tH) 0) (eq (outP bP bK bH oP oK oH tP tK tH) (outK bP bK bH oP oK oH tP tK tH) (outH bP bK bH oP oK oH tP tK tH) tP tK tH)))
        (=> (eq bP bK bH tP tK tH) (and (= (code bP bK bH oP oK oH tP tK tH) 0) (eq (outP bP bK bH oP oK oH tP tK tH) (outK bP bK bH oP oK oH tP tK tH) (outH bP bK bH oP oK oH tP tK tH) oP oK oH)))
        (=> (eq oP oK oH tP tK tH) (and (= (code bP bK bH oP oK oH tP tK tH) 0) (eq (outP bP bK bH oP oK oH tP tK tH) (outK bP bK bH oP oK oH tP tK tH) (outH bP bK bH oP oK oH tP tK tH) oP oK oH))))`,
)
mergeGroup(
  "citc merge: add-add, modify-delete, type-conflict and modify-modify partition all conflicts",
  "(distinct (code bP bK bH oP oK oH tP tK tH) 0)",
  `(and (= (= (code bP bK bH oP oK oH tP tK tH) 1) (and (not bP) oP tP (not (eq oP oK oH tP tK tH))))
        (= (= (code bP bK bH oP oK oH tP tK tH) 2) (and bP (or (and (not oP) tP) (and oP (not tP)))))
        (= (= (code bP bK bH oP oK oH tP tK tH) 3) (and bP oP tP (distinct oK tK)))
        (= (= (code bP bK bH oP oK oH tP tK tH) 4) (and bP oP tP (= oK tK) (distinct oH tH))))`,
)

// ---------------------------------------------------------------------------
// 7. CitC sandbox-delegated token lifetime (worker/citc/Auth.ts) — 1 proof
// ---------------------------------------------------------------------------
const citcAuth = source("worker/citc/Auth.ts")
const signSandboxGuard = citcAuth.guard("payload.sandbox !== undefined")
assert(signSandboxGuard.thenStatement.getText().includes('throw new Error("Invalid sandbox delegation")'),
  "Auth.ts: signSandboxGuard must throw Invalid sandbox delegation")
const verifyExpiredGuard = citcAuth.guard("nowMs > obj.expMs")
assert(verifyExpiredGuard.thenStatement.getText().replaceAll(/\s+/g, " ").includes('return { ok: false, reason: "expired" }'),
  "Auth.ts: verifyExpiredGuard must return expired")
const verifySandboxGuard = citcAuth.guard("obj.sandbox !== undefined")
assert(verifySandboxGuard.thenStatement.getText().replaceAll(/\s+/g, " ").includes('return { ok: false, reason: "invalid_sandbox_delegation" }'),
  "Auth.ts: verifySandboxGuard must return invalid_sandbox_delegation")
assert(verifyExpiredGuard.pos < verifySandboxGuard.pos, "Auth.ts: expiry check must precede sandbox check")

const tokenEnv = {
  "payload.sandbox !== undefined": "isSandbox",
  "!/^[A-Za-z0-9._:-]{1,128}$/.test(payload.sandbox)": "(not validSandbox)",
  "payload.repos === undefined": "(not hasRepos)",
  "payload.expMs": "exp",
  "payload.iatMs": "iat",
  "obj.sandbox !== undefined": "isSandbox",
  'typeof obj.sandbox !== "string"': "(not validSandbox)",
  "!/^[A-Za-z0-9._:-]{1,128}$/.test(obj.sandbox)": "(not validSandbox)",
  "repos === undefined": "(not hasRepos)",
  "obj.expMs": "exp",
  "obj.iatMs": "iat",
  nowMs: "now",
}
const signRejectExpr = translate(signSandboxGuard.expression, tokenEnv)
const verifyRejectExpr = `(or ${translate(verifyExpiredGuard.expression, tokenEnv)} ${translate(verifySandboxGuard.expression, tokenEnv)})`
const tokenGroup = group(
  [
    ints("iat exp now"),
    bools("isSandbox validSandbox hasRepos"),
    `(define-fun signReject () Bool ${signRejectExpr})`,
    `(define-fun verifyReject () Bool ${verifyRejectExpr})`,
  ],
  "(and isSandbox (>= iat 0) (>= now 0))",
)
tokenGroup(
  "citc auth: every verified sandbox token has 1..60000ms lifetime inside [iat, exp] and sign rejection implies verify rejection",
  "true",
  `(and (=> signReject verifyReject)
        (=> (not verifyReject)
            (and validSandbox hasRepos (< 0 (- exp iat)) (<= (- exp iat) 60000) (<= iat now) (<= now exp))))`,
)

// ---------------------------------------------------------------------------
// 8. Code Mode execute timeout clamping (worker/CodeModeMcp.ts) — 1 proof
// ---------------------------------------------------------------------------
const mcp = source("worker/CodeModeMcp.ts")
const mcpDefault = translate(mcp.init("DEFAULT_EXECUTE_TIMEOUT_MS"), {})
const mcpMin = translate(mcp.init("MIN_EXECUTE_TIMEOUT_MS"), {})
const mcpMax = translate(mcp.init("MAX_EXECUTE_TIMEOUT_MS"), {})
const mcpEnv = {
  'typeof rawTimeoutMs === "number" && Number.isFinite(rawTimeoutMs)': "finite",
  rawTimeoutMs: "v",
  DEFAULT_EXECUTE_TIMEOUT_MS: `(to_real ${mcpDefault})`,
  MIN_EXECUTE_TIMEOUT_MS: `(to_real ${mcpMin})`,
  MAX_EXECUTE_TIMEOUT_MS: `(to_real ${mcpMax})`,
}
const timeoutExpr = translate(mcp.init("timeoutMs"), mcpEnv)
const mcpGroup = group(
  [
    reals("x y"),
    ints("k"),
    bools("finite"),
    `(define-fun clamp ((finite Bool) (v Real)) Int ${timeoutExpr})`,
  ],
  "(<= x y)",
)
mcpGroup(
  "code mode mcp: timeoutMs clamping is total, monotone, idempotent, preserves in-range ints, and defaults non-finite to 15000",
  "true",
  `(and (<= 100 (clamp finite x) 60000)
        (= (clamp false x) 15000)
        (<= (clamp finite x) (clamp finite y))
        (= (clamp true (to_real (clamp finite x))) (clamp finite x))
        (=> (<= 100 k 60000) (= (clamp true (to_real k)) k)))`,
)

assert.equal(checks.length, 20, "Expected exactly 20 formal proofs")
const results = execFileSync("z3", ["-in"], {
  input: checks.map(c => c.query).join("\n"),
  encoding: "utf8",
}).trim().split(/\s+/)
assert.equal(results.length, checks.length * 2, results.join(" "))
for (const { name } of checks) {
  assert.equal(results.shift(), "sat", "Empty domain: " + name)
  assert.equal(results.shift(), "unsat", "Counterexample or unknown: " + name)
  console.log("proved", name)
}
