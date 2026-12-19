// Proofs of the arithmetic and decision kernels behind the shell: line editing,
// terminal resize, edge rate limiting, quota admission, the driver lease and
// compute accrual. Every checked expression is parsed from production source and
// translation fails on unsupported syntax, so an edit to a kernel either changes
// the proof obligation or stops the run. Each query needs a witness for its
// domain and an unsat negation; unknown fails.
//
// Whole numbers, including millisecond timestamps, are Int. Division is only
// accepted under Math.floor or Math.ceil with a positive literal divisor. Only
// the fractional resize request is Real. NaN, infinities and values beyond
// 2^53 are outside the model.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import ts from "typescript"

function source(path) {
  const text = readFileSync(new URL("../" + path, import.meta.url), "utf8")
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
  assert.equal(file.parseDiagnostics.length, 0)
  const nodes = []
  ;(function walk(n) {
    nodes.push(n)
    ts.forEachChild(n, walk)
  })(file)
  const pick = (what, test, count = 1) => {
    const found = nodes.filter(test)
    assert.equal(found.length, count, path + ": expected " + count + " of " + what)
    return found
  }
  return {
    init: name => pick("const " + name, n => ts.isVariableDeclaration(n) && n.name.getText() === name)[0].initializer,
    guards: (prefix, count = 1) => pick("if " + prefix, n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix), count),
    assign: (target, prefix, op = "=") => pick(target + " " + op + " " + prefix, n => ts.isBinaryExpression(n) &&
      n.operatorToken.getText() === op && n.left.getText() === target && n.right.getText().startsWith(prefix))[0].right,
    prop: name => pick(name + ":", n => ts.isPropertyAssignment(n) && n.name.getText() === name)[0].initializer,
    exact: snippet => pick(snippet, n => ts.isBinaryExpression(n) && n.getText() === snippet)[0],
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
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return "(not " + emit(node.operand) + ")"
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) return "(- " + emit(node.operand) + ")"
  if (ts.isConditionalExpression(node)) return "(ite " + [node.condition, node.whenTrue, node.whenFalse].map(emit).join(" ") + ")"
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
      if (ts.isBinaryExpression(arg) && arg.operatorToken.getText() === "/" && ts.isNumericLiteral(arg.right) && literal(arg.right) !== "0") {
        // SMT-LIB div rounds toward negative infinity for a positive divisor.
        const quotient = n => "(div " + n + " " + literal(arg.right) + ")"
        return callee === "Math.floor" ? quotient(emit(arg.left)) : "(- " + quotient("(- " + emit(arg.left) + ")") + ")"
      }
      if (callee === "Math.floor") return "(to_int " + emit(arg) + ")"
    }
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
const bools = names => names.split(" ").map(n => "(declare-const " + n + " Bool)").join("\n")
const group = (declarations, base) => (name, domain, claim) =>
  prove(name, declarations.join("\n"), "(and " + base + " " + domain + ")", claim)

// Line editor. The line is an array of code points, the cursor an index into
// it. History holds `limit` entries and index `limit` is the unsent draft.
const input = source("src/protocol/TerminalInput.ts")
const cell = { "this.#cursor": "c", "this.#line.length": "len" }
const recall = { limit: "limit", "this.#historyIndex": "idx", "key === TerminalKey.up": "up", next: "next" }
const cap = input.guards("this.#history.length > 100")[0]
assert.equal(cap.thenStatement.getText(), "this.#history.shift()")
const editor = group([ints("len c idx limit size"), bools("up"),
  `(define-fun left ((c Int)) Int ${translate(input.assign("this.#cursor", "Math.max"), cell)})`,
  `(define-fun right ((c Int)) Int ${translate(input.assign("this.#cursor", "Math.min"), cell)})`,
  `(define-fun next () Int ${translate(input.init("next"), recall)})`,
  `(define-fun noop () Bool ${translate(input.guards("next === this.#historyIndex")[0].expression, recall)})`,
  `(define-fun kept () Int (ite ${translate(cap.expression, { "this.#history.length": "(+ size 1)" })} size (+ size 1)))`,
], "(and (<= 0 c len) (<= 0 idx limit 100) (<= 0 size 100))")
editor("arrow keys move the cursor at most one cell and never outside the line", "true",
  "(and (<= 0 (left c) len) (<= 0 (right c) len) (<= (- c 1) (left c) c) (<= c (right c) (+ c 1)))")
editor("left and right are inverse away from the line ends and stick only at them", "true",
  `(and (=> (< c len) (= (left (right c)) c)) (=> (> c 0) (= (right (left c)) c))
        (= (= (left c) c) (= c 0)) (= (= (right c) c) (= c len)))`)
editor("history recall stays within the stored entries plus the draft slot", "true",
  `(and (<= 0 next limit) (=> up (<= (- idx 1) next idx)) (=> (not up) (<= idx next (+ idx 1)))
        (=> (and up (not noop)) (< next limit)))`)
editor("a recall key is ignored exactly at the oldest entry going up and at the draft going down", "true",
  "(= noop (or (and up (= idx 0)) (and (not up) (= idx limit))))")
editor("recording a command keeps between one and one hundred history entries", "true",
  "(and (<= 1 kept 100) (=> (< size 100) (= kept (+ size 1))))")

// Resize requests are arbitrary finite numbers from the driver's browser.
const pty = source("worker/SandboxObject.ts")
const request = { "msg.cols": "v", "msg.rows": "v" }
const resize = group(["(declare-const x Real)", "(declare-const y Real)", "(declare-const z Real)",
  `(define-fun cols ((v Real)) Int ${translate(pty.init("cols"), request)})`,
  `(define-fun rows ((v Real)) Int ${translate(pty.init("rows"), request)})`,
], "true")
resize("every resize reaches the terminal within 10..400 columns and 4..200 rows, saturating outside", "true",
  `(and (<= 10 (cols x) 400) (<= 4 (rows y) 200)
        (=> (< x 10) (= (cols x) 10)) (=> (>= x 400) (= (cols x) 400))
        (=> (< y 4) (= (rows y) 4)) (=> (>= y 200) (= (rows y) 200)))`)
resize("an in-range fractional size becomes the whole cell that contains it",
  "(and (<= 10 x) (< x 401) (<= 4 y) (< y 201))",
  `(and (<= (to_real (cols x)) x) (< x (to_real (+ (cols x) 1)))
        (<= (to_real (rows y)) y) (< y (to_real (+ (rows y) 1))))`)
resize("clamping preserves order and applying it twice changes nothing", "(<= x z)",
  `(and (<= (cols x) (cols z)) (<= (rows x) (rows z))
        (= (cols (to_real (cols x))) (cols x)) (= (rows (to_real (rows y))) (rows y)))`)

// One local fixed-window bucket. `live` is whether the key has a bucket. The
// invariant is what every stored bucket satisfies once the clock has not moved
// backwards since it was written.
const rate = source("worker/RateLimit.ts")
const bucket = {
  existing: "live", "existing.resetAtMs": "reset", "existing.count": "count",
  currentMs: "now", "rule.limit": "limit", "rule.windowSeconds": "window",
}
const expired = rate.guards("!existing || existing.resetAtMs <= currentMs")[0]
const exhausted = rate.guards("existing.count >= rule.limit")[0]
assert(expired.pos < exhausted.pos && exhausted.thenStatement.getText().includes("allowed: false"))
const limiter = group([ints("count reset now limit window"), bools("live"),
  `(define-fun fresh () Bool ${translate(expired.expression, bucket)})`,
  `(define-fun refused () Bool (and (not fresh) ${translate(exhausted.expression, bucket)}))`,
  `(define-fun retry () Int ${translate(rate.init("retryAfterSeconds"), bucket)})`,
  `(define-fun count2 () Int (ite fresh ${translate(rate.prop("count"), bucket)}
    (ite refused count (+ count ${translate(rate.assign("existing.count", "1", "+="), bucket)}))))`,
  `(define-fun reset2 () Int (ite fresh ${translate(rate.prop("resetAtMs"), bucket)} reset))`,
], `(and (>= now 0) (>= limit 1) (>= window 1)
  (=> live (and (<= 1 count limit) (<= reset (+ now (* window 1000))))))`)
limiter("Retry-After is 1..window seconds, long enough to reopen the window and never a whole second too long", "refused",
  `(and (<= 1 retry window) (<= reset (+ now (* retry 1000)))
        (=> (> retry 1) (> reset (+ now (* (- retry 1) 1000)))))`)
limiter("a window admits at most its limit and a refusal leaves the bucket untouched", "true",
  `(and (<= 1 count2 limit) (= refused (and live (> reset now) (= count limit)))
        (=> refused (and (= count2 count) (= reset2 reset))))`)
limiter("after any request the stored deadline is in the future and at most one window away", "true",
  "(and (< now reset2) (<= reset2 (+ now (* window 1000))))")

// Quota admission returns the first exhausted metric: 1 sandboxes, 2 compute,
// 3 forks, 0 admitted. The order and the reported metric come from source.
const policy = source("worker/Policy.ts")
const usage = {
  "isMaintainer(user)": "maintainer", "quota.unlimited": "unlimited",
  "quota.activeSandboxes": "a", "quota.maxSandboxes": "maxA",
  "quota.computeMinutesToday": "m", "quota.maxComputeMinutesPerDay": "maxM",
  "quota.forksToday": "f", "quota.maxForksPerDay": "maxF",
  activeGlobalSandboxes: "g", maxGlobalActiveSandboxes: "maxG",
}
const exempt = policy.guards("isMaintainer(user) || quota.unlimited", 2)
const metrics = ["activeSandboxes", "computeMinutesToday", "forksToday"].map(metric => {
  const guard = policy.guards("quota." + metric + " >=")[0]
  assert(guard.thenStatement.getText().includes('metric: "' + metric + '"'))
  return guard
})
const delegated = policy.pick("create check inside fork", n => ts.isYieldExpression(n) && n.getText() === "yield* checkSandboxCreateQuota(user, quota)")[0]
const order = [exempt[0], metrics[0], metrics[1], exempt[1], delegated, metrics[2]].map(n => n.pos)
assert.deepEqual(order, [...order].sort((p, q) => p - q))
const full = policy.pick("capacity check", n => ts.isConditionalExpression(n) && n.condition.getText().startsWith("activeGlobalSandboxes >="))[0]
const [sandboxes, compute, forks] = metrics.map(guard => translate(guard.expression, usage))
const quota = group([ints("a m f maxA maxM maxF g maxG a2 m2 f2"), bools("maintainer unlimited"),
  `(define-fun create ((a Int) (m Int)) Int (ite ${translate(exempt[0].expression, usage)} 0 (ite ${sandboxes} 1 (ite ${compute} 2 0))))`,
  `(define-fun fork ((a Int) (m Int) (f Int)) Int (ite ${translate(exempt[1].expression, usage)} 0
    (ite (distinct (create a m) 0) (create a m) (ite ${forks} 3 0))))`,
  `(define-fun full () Bool ${translate(full.condition, usage)})`,
], "(and (>= a 0) (>= m 0) (>= f 0) (>= g 0) (>= maxA 0) (>= maxM 0) (>= maxF 0) (>= maxG 0))")
quota("an admitted metered fork fits every limit after it is counted",
  "(and (not maintainer) (not unlimited) (= (fork a m f) 0) (not full))",
  "(and (<= (+ a 1) maxA) (< m maxM) (<= (+ f 1) maxF) (<= (+ g 1) maxG))")
quota("fork admission repeats every create refusal with the same metric and exempts the same people", "true",
  `(and (=> (or maintainer unlimited) (and (= (fork a m f) 0) (= (create a m) 0)))
        (=> (distinct (create a m) 0) (= (fork a m f) (create a m)))
        (=> (or (= (fork a m f) 0) (= (fork a m f) 3)) (= (create a m) 0)))`)
quota("more usage never lifts a refusal and can only move it to an earlier metric",
  "(and (<= a a2) (<= m m2) (<= f f2) (distinct (fork a m f) 0))",
  "(<= 1 (fork a2 m2 f2) (fork a m f))")

// Driver identities are positive integers and 0 is an empty seat. The three
// early returns of claimDriver keep the lease; the fall-through seats the claimant.
const lease = source("worker/DriverLease.ts")
const seat = {
  canDrive: "canDrive", "lease.driver": "(distinct driver 0)", "lease.driver !== null": "(distinct driver 0)",
  "samePrincipal(lease.driver, principal)": "(= driver p)", "options?.force": "force",
}
const refusals = [
  lease.guards("!canDrive")[0],
  lease.guards("lease.driver && samePrincipal(lease.driver, principal)", 2)[1],
  lease.guards("lease.driver !== null && !options?.force")[0],
]
const seated = lease.pick("seated claimant", n => ts.isPropertyAssignment(n) && n.name.getText() === "driver" &&
  n.initializer.getText() === "principal" && ts.isPropertyAssignment(n.parent.parent) && n.parent.parent.name.getText() === "lease")[0]
assert(seated.parent.parent.parent.getText().includes("granted: true"))
let granted = "true"
let position = seated.pos
for (const guard of [...refusals].reverse()) {
  assert(lease.init("claimDriver").pos < guard.pos && guard.pos < position)
  position = guard.pos
  const result = guard.thenStatement.getText().replaceAll(/\s+/g, " ")
  const match = /^(?:\{ )?return \{ lease, granted: (true|false) \}(?: \})?$/.exec(result)
  assert(match, "Unmodeled claimDriver return: " + result)
  granted = "(ite " + translate(guard.expression, seat) + " " + match[1] + " " + granted + ")"
}
const claim = group([ints("driver p"), bools("canDrive force"),
  `(define-fun kept ((force Bool)) Bool (or ${refusals.map(guard => translate(guard.expression, seat)).join(" ")}))`,
  `(define-fun granted ((force Bool)) Bool ${granted})`,
  "(define-fun driver2 ((force Bool)) Int (ite (kept force) driver p))",
], "(and (>= driver 0) (>= p 1))")
claim("a grant always seats the claimant and needs drive permission; a refusal changes nothing", "true",
  `(and (=> (granted force) (and canDrive (= (driver2 force) p)))
        (=> (not (granted force)) (= (driver2 force) driver)))`)
claim("only a forced claim displaces another driver, and force is irrelevant when the seat is free or already held", "true",
  `(and (=> (and (distinct driver 0) (distinct driver p))
            (and (not (granted false)) (= (driver2 false) driver) (= (granted true) canDrive)))
        (=> (or (= driver 0) (= driver p))
            (and (= (granted true) (granted false)) (= (granted force) canDrive) (= (driver2 true) (driver2 false)))))`)

// Compute accrual. `last` is the watermark up to which a sandbox has been
// billed. The SQLite store and the memory store each carry the kernel; both are
// parsed. The UTC day start enters the billing proofs only through the bounds
// proved for it first, which keeps the 86,400,000 quotient out of those queries.
const sqlite = source("worker/HubObject.ts")
const memory = source("worker/HubCore.ts")
const clock = { nowMs: "now", dayStart: "day", stopped: "stopped", "row.lastAt": "last", last: "last" }
const accrual = [ints("now day last"), bools("stopped"),
  `(define-fun utc () Int ${translate(memory.init("utcDayStartMs").body, clock)})`]
for (const [suffix, store] of [["A", sqlite], ["B", memory]]) {
  const local = { ...clock }
  for (const name of ["start", "elapsedMs", "minutes"]) {
    accrual.push(`(define-fun ${name}${suffix} () Int ${translate(store.init(name), local)})`)
    local[name] = name + suffix
  }
  accrual.push(`(define-fun mark${suffix} () Int ${translate(store.exact("start + minutes * 60_000"), local)})`)
  accrual.push(`(define-fun runs${suffix} () Bool ${translate(store.guards("minutes >= 1")[0].expression, local)})`)
}
const billing = group(accrual, "(>= now 0)")
const today = "(<= day now) (< now (+ day 86400000)) (<= last now)"
billing("the UTC day start is the one midnight within the last 24 hours", "true",
  "(and (<= utc now) (< now (+ utc 86400000)) (= (mod utc 86400000) 0))")
billing("a running sandbox is billed whole minutes and its watermark advances without passing now",
  "(and " + today + " (not stopped) runsA)",
  `(and (<= (* minutesA 60000) elapsedMsA) (< startA markA) (<= markA now) (< (- now markA) 60000)
        (<= minutesA 1440))`)
billing("stopping bills the unbilled time rounded up to a minute, nothing under one second and nothing before today",
  "(and " + today + " stopped)",
  `(and (= (= minutesA 0) (< elapsedMsA 1000)) (<= minutesA 1440)
        (=> (>= elapsedMsA 1000) (and (<= elapsedMsA (* minutesA 60000)) (< (* minutesA 60000) (+ elapsedMsA 60000)))))`)
billing("the SQLite and memory stores bill identical minutes and move the watermark identically", "true",
  "(and (= startA startB) (= elapsedMsA elapsedMsB) (= minutesA minutesB) (= markA markB) (= runsA runsB))")

assert.equal(checks.length, 20)
const results = execFileSync("z3", ["-in"], { input: checks.map(c => c.query).join("\n"), encoding: "utf8" }).trim().split(/\s+/)
assert.equal(results.length, checks.length * 2, results.join(" "))
for (const { name } of checks) {
  assert.equal(results.shift(), "sat", "Empty domain: " + name)
  assert.equal(results.shift(), "unsat", "Counterexample or unknown: " + name)
  console.log("proved", name)
}
