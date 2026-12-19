// Z3 proofs of the decision kernels behind sandbox records and the gates in
// front of them: which sandboxes a person sees, is charged for and gets back,
// the stop and commit transitions, changeset replay and stacking, the browser
// origin gates, canary run history, and the hosted terminal's buffers and sizes.
//
// Every guard, transition and constant is parsed from production source. The
// hub keeps two copies of several predicates (a store's indexed query and the
// fallback scan in HubCore), so those proofs compare the two copies as written.
// Translation throws on any syntax it does not model, so an edit to a kernel
// either changes the proof obligation or stops the run. Each query needs a
// witness for its domain (sat) and an unsatisfiable negated claim (unsat).
//
// A sandbox status is its index in the SandboxStatus literal list. Identities
// are compared only for equality and are modelled as Booleans or Ints. Sizes
// are Int; a resize request is Real. One fact is assumed and not parsed: Base64
// encodes n bytes as 4 * ceil(n / 3) characters.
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
    pick,
    init: name => pick("const " + name, n => ts.isVariableDeclaration(n) && n.name.getText() === name)[0].initializer,
    guard: prefix => pick("if " + prefix, n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix))[0],
    // An arrow function written as a single expression, found by how that expression begins.
    arrow: prefix => pick("=> " + prefix, n => ts.isArrowFunction(n) && !ts.isBlock(n.body) && n.body.getText().startsWith(prefix))[0].body,
    // An arrow function with a statement body, found by its first statement.
    block: prefix => pick("=> { " + prefix, n => ts.isArrowFunction(n) && ts.isBlock(n.body) &&
      n.body.statements[0]?.getText().startsWith(prefix) === true)[0].body.statements,
    exact: (snippet, count = 1) => pick(snippet, n => ts.isBinaryExpression(n) && n.getText() === snippet, count),
  }
}

const schemas = source("src/protocol/Schemas.ts")
const statusList = schemas.init("SandboxStatus")
assert(ts.isCallExpression(statusList) && statusList.expression.getText() === "Schema.Literals" &&
  ts.isArrayLiteralExpression(statusList.arguments[0]), "Schemas.ts: SandboxStatus must be a literal list")
const statuses = statusList.arguments[0].elements.map(element => {
  assert(ts.isStringLiteral(element), "Schemas.ts: unexpected sandbox status")
  return element.text
})
const S = name => {
  assert(statuses.includes(name), "Schemas.ts: missing sandbox status " + name)
  return String(statuses.indexOf(name))
}
const lastStatus = String(statuses.length - 1)

const operators = new Map(Object.entries({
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
  // The only strings with a model are sandbox statuses; every other comparison must be named in env.
  if (ts.isStringLiteral(node) && statuses.includes(node.text)) return S(node.text)
  if (node.kind === ts.SyntaxKind.TrueKeyword) return "true"
  if (node.kind === ts.SyntaxKind.FalseKeyword) return "false"
  if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) return emit(node.expression)
  if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) return "(not " + emit(node.operand) + ")"
  if (ts.isConditionalExpression(node)) return "(ite " + [node.condition, node.whenTrue, node.whenFalse].map(emit).join(" ") + ")"
  if (ts.isBinaryExpression(node)) {
    const op = operators.get(node.operatorToken.getText())
    if (op === "*") assert(ts.isNumericLiteral(node.left) || ts.isNumericLiteral(node.right), "Nonlinear product: " + text)
    if (op) return "(" + [op, emit(node.left), emit(node.right)].join(" ") + ")"
  }
  if (ts.isCallExpression(node)) {
    const callee = node.expression.getText()
    if ((callee === "Math.max" || callee === "Math.min") && node.arguments.length === 2) {
      const [a, b] = node.arguments.map(emit)
      return "(ite (" + (callee === "Math.max" ? ">=" : "<=") + " " + a + " " + b + ") " + a + " " + b + ")"
    }
    if (callee === "Math.floor" && node.arguments.length === 1) return "(to_int " + emit(node.arguments[0]) + ")"
  }
  throw new Error("Unmodeled expression: " + text)
}
// A predicate written as guarded returns: `if (c) return a` ... `return z`.
function decide(statements, env) {
  const [first, ...rest] = statements
  assert(first, "A decision fell off the end of its function")
  if (ts.isReturnStatement(first) && first.expression) return translate(first.expression, env)
  if (ts.isIfStatement(first) && !first.elseStatement) {
    const then = ts.isBlock(first.thenStatement) ? [...first.thenStatement.statements] : [first.thenStatement]
    return "(ite " + translate(first.expression, env) + " " + decide(then, env) + " " + decide(rest, env) + ")"
  }
  throw new Error("Unmodeled statement: " + first.getText())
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
const def = (name, sort, body, params = "") => "(define-fun " + name + " (" + params + ") " + sort + " " + body + ")"

// ---------------------------------------------------------------------------
// 1. Which sandboxes a person is shown (worker/HubCore.ts). The memory store
// filters first; HubCore filters what any store returns and adds admission.
// ---------------------------------------------------------------------------
const core = source("worker/HubCore.ts")
const record = {
  "s.status": "st", "s.isMain": "main",
  's.id.startsWith("cloud-")': "cloud",
  "s.repo": "hasRepo", "s.repo !== null": "hasRepo", "s.repo === null": "(not hasRepo)",
  's.kind === "empty"': "scratch", 's.kind === "repo"': "repoKind",
}
const storeView = {
  ...record,
  "s.ownerId !== query.userId": "(not own)", "s.ownerId === query.userId": "own",
  "query.kind": "hasKind", "s.kind !== query.kind": "kindDiffers",
  "query.repoSlug": "hasSlug", "repoSlug(s.repo.org, s.repo.repo) === query.repoSlug": "slugMatch",
  "query.isMaintainer": "maint",
}
const coreView = {
  ...record,
  "s.ownerId !== user.id": "(not own)", "s.ownerId === user.id": "own",
  "self.admission.isApproved(s.repo.org, s.repo.repo)": "approved",
  "filter?.kind": "hasKind", "s.kind !== filter.kind": "kindDiffers",
  "targetSlug !== undefined": "hasSlug", "repoSlug(s.repo.org, s.repo.repo) === targetSlug": "slugMatch",
  'user.role === "maintainer"': "maint",
}
const visibility = [
  ints("st"), bools("cloud own hasKind kindDiffers hasSlug hasRepo slugMatch scratch maint approved"),
  def("kept", "Bool", decide(core.block('if (s.status === "stopped") return false'), storeView)),
  def("shown", "Bool", decide(core.block('if (s.status === "stopped" || (s.id.startsWith("cloud-")'), coreView)),
]
const anyStatus = "(<= 0 st " + lastStatus + ")"
prove("sandbox list: the store never withholds a sandbox the hub would show, and they agree on every admitted repository",
  visibility, anyStatus,
  "(and (= shown (and kept (or (not hasRepo) approved))) (=> (or (not hasRepo) approved) (= shown kept)))")
prove("sandbox list: the store keeps exactly the live sandboxes that pass the filters and are the viewer's to see, and shows a person their own",
  visibility, anyStatus,
  `(and (= kept (and (distinct st ${S("stopped")}) (or (not cloud) own) (or (not hasKind) (not kindDiffers))
                     (ite hasSlug (and hasRepo slugMatch) (or (not scratch) own maint))))
        (=> (and (distinct st ${S("stopped")}) own (not hasKind) (not hasSlug) (or (not hasRepo) approved)) (and kept shown))
        (=> (and scratch (not hasSlug) (not own) (not maint)) (and (not shown) (not kept))))`)

// ---------------------------------------------------------------------------
// 2. What counts against capacity and quota (worker/HubCore.ts), against the
// definition of a runnable sandbox (src/protocol/Schemas.ts).
// ---------------------------------------------------------------------------
const runnableFn = schemas.init("sandboxIsRunnable")
assert(ts.isArrowFunction(runnableFn), "Schemas.ts: sandboxIsRunnable must be an arrow function")
const runnable = def("runnable", "Bool", translate(runnableFn.body, {
  "sandbox !== null": "true", "sandbox !== undefined": "true", "sandbox.status": "st",
}), "(st Int)")
const owned = {
  ...record,
  "s.ownerId === userId": "own", "s.ownerId === user.id": "own", "s.ownerId === ownerId": "own",
  "isRepoApproved(s.repo.org, s.repo.repo)": "approved",
  "self.admission.isApproved(s.repo.org, s.repo.repo)": "approved",
}
const livePrefix = '!s.isMain && s.status !== "stopped" && s.status !== "stopping"'
const counting = [
  ints("st"), bools("main own hasRepo approved"), runnable,
  def("globalStore", "Bool", translate(core.guard(livePrefix).expression, owned)),
  def("globalScan", "Bool", translate(core.arrow(livePrefix), owned)),
  def("chargedStore", "Bool", translate(core.guard("s.ownerId === userId &&").expression, owned)),
  def("chargedScan", "Bool", translate(core.arrow("s.ownerId === user.id && !s.isMain"), owned)),
]
prove("capacity: the store and the fallback scan count exactly the runnable sandboxes that are not a shared main",
  counting, anyStatus,
  "(and (= globalStore globalScan) (= globalStore (and (not main) (runnable st))))")
prove("quota: both paths charge an owner alike, and a stop in flight stays charged while it frees global capacity",
  counting, anyStatus,
  `(and (= chargedStore chargedScan)
        (= chargedStore (and own (not main) (distinct st ${S("stopped")}) (distinct st ${S("recovery-required")}) (or (not hasRepo) approved)))
        (=> (and own (not main) (= st ${S("stopping")}) (or (not hasRepo) approved)) (and chargedStore (not globalStore)))
        (=> (or (= st ${S("stopped")}) (= st ${S("recovery-required")})) (not chargedStore))
        (=> (and globalStore own (or (not hasRepo) approved)) chargedStore))`)

// ---------------------------------------------------------------------------
// 3. Which existing sandbox an open request returns (worker/HubCore.ts).
// ---------------------------------------------------------------------------
const reuse = {
  ...owned,
  "repoSlug(s.repo.org, s.repo.repo) === slug": "slugMatch",
  isMain: "wantMain", "s.branch === branch": "branchMatch", "s.branch === targetBranch": "branchMatch",
}
const reopening = [
  ints("st"), bools("main own hasRepo cloud scratch repoKind slugMatch wantMain branchMatch"), runnable,
  def("scratchStore", "Bool", translate(core.guard('s.kind === "empty" &&').expression, reuse)),
  def("scratchScan", "Bool", translate(core.arrow('s.kind === "empty" && !s.id.startsWith("cloud-")'), reuse)),
  def("repoStore", "Bool", translate(core.guard('s.kind === "repo" &&').expression, reuse)),
  def("repoScan", "Bool", translate(core.arrow('s.kind === "repo" && !s.id.startsWith("cloud-")'), reuse)),
]
prove("reopening scratch: either path returns exactly the caller's own runnable scratch sandbox that is not a cloud fork",
  reopening, anyStatus,
  "(and (= scratchStore scratchScan) (= scratchStore (and scratch (not cloud) own (runnable st))))")
prove("reopening a repository: either path returns exactly a runnable sandbox of that repository, main for main and the named branch otherwise",
  reopening, anyStatus,
  `(and (= repoStore repoScan)
        (= repoStore (and repoKind hasRepo slugMatch (not cloud) (runnable st) (ite wantMain main branchMatch)))
        (=> (and repoStore wantMain) main)
        (=> (and repoStore (not wantMain)) branchMatch))`)

// ---------------------------------------------------------------------------
// 4. Stop: the request and its completion (worker/HubCore.ts). Each record
// written names its lease; the empty lease is read from worker/DriverLease.ts.
// A driver is modelled as present or absent and the viewers by their number.
// ---------------------------------------------------------------------------
const leaseSource = source("worker/DriverLease.ts")
const emptyLeaseFn = leaseSource.init("emptyLease")
assert(ts.isArrowFunction(emptyLeaseFn) && emptyLeaseFn.parameters.length === 0 && ts.isParenthesizedExpression(emptyLeaseFn.body) &&
  ts.isObjectLiteralExpression(emptyLeaseFn.body.expression) &&
  emptyLeaseFn.body.expression.properties.every(p => ts.isPropertyAssignment(p)) &&
  emptyLeaseFn.body.expression.properties.map(p => p.name.getText()).sort().join() === "acquiredAt,driver,viewers",
  "DriverLease.ts: emptyLease must return one literal lease")
const emptyField = name => emptyLeaseFn.body.expression.properties.find(p => p.name.getText() === name).initializer
const emptyLease = {
  driver: emptyField("driver").kind === ts.SyntaxKind.NullKeyword ? "false"
    : ts.isObjectLiteralExpression(emptyField("driver")) ? "true"
    : assert.fail("DriverLease.ts: unmodeled initial driver " + emptyField("driver").getText()),
  viewers: ts.isArrayLiteralExpression(emptyField("viewers")) ? String(emptyField("viewers").elements.length)
    : assert.fail("DriverLease.ts: unmodeled initial viewers " + emptyField("viewers").getText()),
}
core.pick("emptyLease import", n => ts.isImportSpecifier(n) && n.name.getText() === "emptyLease" && !n.propertyName &&
  n.parent.parent.parent.moduleSpecifier.getText() === '"./DriverLease.ts"')
// The lease a record literal stores: the production empty lease, or the lease offered to it.
function leaseWritten(record, what, offered) {
  assert(ts.isObjectLiteralExpression(record), "HubCore.ts: " + what + " must write a record literal")
  const named = record.properties.filter(p => (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) && p.name.getText() === "lease")
  assert.equal(named.length, 1, "HubCore.ts: " + what + " must store exactly one lease")
  assert(record.properties.every(p => !ts.isSpreadAssignment(p) || record.properties.indexOf(p) < record.properties.indexOf(named[0])),
    "HubCore.ts: " + what + " must not let a spread overwrite its lease")
  if (ts.isShorthandPropertyAssignment(named[0])) {
    assert(offered, "HubCore.ts: " + what + " stores a lease this proof was not given")
    return offered
  }
  const written = named[0].initializer
  assert(ts.isCallExpression(written) && written.expression.getText() === "emptyLease" && written.arguments.length === 0,
    "HubCore.ts: " + what + " stores an unmodeled lease " + written.getText())
  return emptyLease
}
const stopRequest = core.pick("stop request transition", n => ts.isConditionalExpression(n) &&
  n.condition.getText().startsWith('(current.status === "stopped" || current.status === "recovery-required")'))[0]
assert.equal(stopRequest.whenTrue.getText(), "current", "HubCore.ts: a finished sandbox must be returned unchanged")
assert(ts.isObjectLiteralExpression(stopRequest.whenFalse), "HubCore.ts: a stop request must write a new record")
const requested = stopRequest.whenFalse.properties.filter(p => ts.isPropertyAssignment(p) && p.name.getText() === "status")
assert(requested.length === 1 && ts.isStringLiteral(requested[0].initializer), "HubCore.ts: a stop request must set one literal status")
const stopLease = leaseWritten(stopRequest.whenFalse, "a stop request")
prove("stop request: every live state becomes stopping with an empty lease, a finished state is left alone, and asking twice changes nothing", [
  ints("st"), runnable,
  def("next", "Int", "(ite " + translate(stopRequest.condition, { "current.status": "st" }) + " st " + S(requested[0].initializer.text) + ")", "(st Int)"),
], anyStatus,
`(and (= (next st) (ite (or (= st ${S("stopped")}) (= st ${S("recovery-required")})) st ${S("stopping")}))
      (= (next (next st)) (next st))
      (not (runnable (next st)))
      (not ${stopLease.driver}) (= ${stopLease.viewers} 0))`)

// The completion runs inside the store's atomic update: a guard that throws, then the record it writes.
const completionGuard = core.guard("current.stopOperationId !== receipt.operationId ||")
const completionBody = completionGuard.parent
assert(ts.isBlock(completionBody) && ts.isArrowFunction(completionBody.parent) && completionBody.statements.length === 2 &&
  completionBody.statements[0] === completionGuard && !completionGuard.elseStatement &&
  flat(completionGuard.thenStatement).startsWith("throw new ChangesetConflictError(") &&
  ts.isCallExpression(completionBody.parent.parent) && completionBody.parent.parent.expression.getText() === "self.#store.modifySandbox",
  "HubCore.ts: a completion must be one guarded write inside the store's atomic update")
const completionWrite = completionBody.statements[1]
assert(ts.isReturnStatement(completionWrite) && completionWrite.expression && ts.isObjectLiteralExpression(completionWrite.expression),
  "HubCore.ts: an accepted completion must return the record it writes")
const completionStatus = completionWrite.expression.properties.filter(p => ts.isPropertyAssignment(p) && p.name.getText() === "status")
assert(completionStatus.length === 1 && completionWrite.expression.properties.indexOf(completionStatus[0]) > 0 &&
  flat(completionWrite.expression.properties[0]) === "...current", "HubCore.ts: an accepted completion must overwrite the current status once")
const completionLease = leaseWritten(completionWrite.expression, "a stop completion")
const completionEnv = { "current.stopOperationId !== receipt.operationId": "(not sameOp)", "current.status": "st", completionStatus: "done" }
prove("stop completion: it is admitted exactly for the reserved operation while stopping or as a replay of the same outcome, and writes that outcome", [
  ints("st"), bools("sameOp recovery"), runnable,
  def("done", "Int", translate(core.init("completionStatus"), { recovery: "recovery" })),
  def("refused", "Bool", translate(completionGuard.expression, completionEnv)),
  def("after", "Int", "(ite refused st " + translate(completionStatus[0].initializer, completionEnv) + ")"),
], anyStatus,
`(and (= done (ite recovery ${S("recovery-required")} ${S("stopped")}))
      (= (not refused) (and sameOp (or (= st ${S("stopping")}) (= st done))))
      (=> (and sameOp (= st ${S("stopping")})) (and (not refused) (= after done)))
      (=> (and sameOp (= st done)) (and (not refused) (= after st)))
      (=> (not refused) (and (= after done) (not (runnable after)) (not ${completionLease.driver}) (= ${completionLease.viewers} 0)))
      (=> refused (= after st))
      (=> (and (= st ${S("stopped")}) recovery) refused)
      (=> (and (= st ${S("recovery-required")}) (not recovery)) refused)
      (=> (runnable st) refused))`)

// ---------------------------------------------------------------------------
// 5. Commit receipts on shared main and leases on a sandbox that is not
// running (worker/HubCore.ts). Commit identities are Ints.
// ---------------------------------------------------------------------------
const headGuard = core.guard("sb.isMain && current.storageHeadCommitId !== sb.storageHeadCommitId")
assert(headGuard.thenStatement.getText().includes("throw new ChangesetConflictError"), "HubCore.ts: a stale main receipt must be refused")
// The head written is read from the record the update returns, in the same atomic update as the guard.
const headWrite = core.pick("main head write", n => ts.isSpreadAssignment(n) && ts.isParenthesizedExpression(n.expression) &&
  ts.isConditionalExpression(n.expression.expression) && n.expression.expression.whenTrue.getText().includes("storageHeadCommitId"))[0]
const headChoice = headWrite.expression.expression
const headRecord = headWrite.parent
assert(ts.isObjectLiteralExpression(headChoice.whenTrue) && headChoice.whenTrue.properties.length === 1 &&
  ts.isPropertyAssignment(headChoice.whenTrue.properties[0]) && headChoice.whenTrue.properties[0].name.getText() === "storageHeadCommitId" &&
  ts.isObjectLiteralExpression(headChoice.whenFalse) && headChoice.whenFalse.properties.length === 0,
  "HubCore.ts: a commit must either set the storage head or leave it alone")
assert(ts.isObjectLiteralExpression(headRecord) && flat(headRecord.properties[0]) === "...current" &&
  headRecord.properties.filter(p => ts.isSpreadAssignment(p)).length === 2 &&
  headRecord.properties.every(p => p === headWrite || p.name?.getText() !== "storageHeadCommitId") &&
  ts.isReturnStatement(headRecord.parent) && headRecord.parent.parent === headGuard.parent &&
  headGuard.parent.statements.indexOf(headGuard) < headGuard.parent.statements.indexOf(headRecord.parent) &&
  ts.isArrowFunction(headGuard.parent.parent) && headGuard.parent.parent.parent.expression?.getText() === "self.#store.modifySandbox",
  "HubCore.ts: the head check and the head write must share one atomic update")
const heads = {
  "sb.isMain": "main", "commit.sha": "sha",
  "current.storageHeadCommitId !== sb.storageHeadCommitId": "(distinct cur seen)",
  "current.storageHeadCommitId !== commit.sha": "(distinct cur sha)",
}
prove("main commit: a receipt is admitted exactly over the head it observed or over itself, moves the head to its commit and can be replayed", [
  ints("cur seen sha"), bools("main"),
  def("refused", "Bool", translate(headGuard.expression, heads), "(cur Int)"),
  def("head", "Int", "(ite " + translate(headChoice.condition, heads) + " " + translate(headChoice.whenTrue.properties[0].initializer, heads) + " cur)", "(cur Int)"),
], "true",
`(and (= (refused cur) (and main (distinct cur seen) (distinct cur sha)))
      (=> (and main (= cur seen)) (and (not (refused cur)) (= (head cur) sha)))
      (=> (and main (= cur sha)) (and (not (refused cur)) (= (head cur) cur)))
      (=> (not main) (and (not (refused cur)) (= (head cur) cur)))
      (=> (and main (not (refused cur))) (and (= (head cur) sha) (not (refused (head cur))))))`)

// updateLease: the offered lease, the branch for a sandbox that is not running, and the running write.
const leaseGuard = core.guard("lease.driver !== null || lease.viewers.length !== 0")
const idleBranch = leaseGuard.parent
const leaseUpdate = idleBranch.parent.parent
assert(ts.isBlock(idleBranch) && ts.isIfStatement(idleBranch.parent) && !idleBranch.parent.elseStatement &&
  idleBranch.statements.length === 2 && idleBranch.statements[0] === leaseGuard && !leaseGuard.elseStatement &&
  flat(leaseGuard.thenStatement).startsWith("throw new ChangesetConflictError(") && ts.isReturnStatement(idleBranch.statements[1]) &&
  ts.isBlock(leaseUpdate) && leaseUpdate.statements.length === 3 && flat(leaseUpdate.statements[0]) === "const lease = updater(current.lease)" &&
  leaseUpdate.statements[1] === idleBranch.parent && ts.isReturnStatement(leaseUpdate.statements[2]) &&
  ts.isArrowFunction(leaseUpdate.parent) && leaseUpdate.parent.parent.expression?.getText() === "self.#store.modifySandbox",
  "HubCore.ts: a lease update must be the offered lease, the branch for a sandbox that is not running, then the running write")
const offeredLease = { driver: "hasDriver", viewers: "viewers" }
const leaseEnv = { "sandboxIsRunnable(current)": "running", "lease.driver !== null": offeredLease.driver, "lease.viewers.length": offeredLease.viewers }
const idleLease = leaseWritten(idleBranch.statements[1].expression, "a lease update on a sandbox that is not running", offeredLease)
const runningLease = leaseWritten(leaseUpdate.statements[2].expression, "a lease update on a running sandbox", offeredLease)
const idle = translate(idleBranch.parent.expression, leaseEnv)
prove("lease record: a running sandbox stores the lease it is offered; any other refuses a held lease and stores the empty one", [
  ints("viewers"), bools("running hasDriver"),
  def("refused", "Bool", "(and " + idle + " " + translate(leaseGuard.expression, leaseEnv) + ")"),
  def("storedDriver", "Bool", "(ite " + idle + " " + idleLease.driver + " " + runningLease.driver + ")"),
  def("storedViewers", "Int", "(ite " + idle + " " + idleLease.viewers + " " + runningLease.viewers + ")"),
], "(>= viewers 0)",
`(and (= refused (and (not running) (or hasDriver (> viewers 0))))
      (=> running (and (not refused) (= storedDriver hasDriver) (= storedViewers viewers)))
      (=> (and (not running) (not hasDriver) (= viewers 0)) (not refused))
      (=> (not running) (and (not storedDriver) (= storedViewers 0)))
      (=> (not refused) (and (= storedDriver hasDriver) (= storedViewers viewers))))`)

// ---------------------------------------------------------------------------
// 6. Changeset request replay and stacked landing order (worker/HubCore.ts).
// ---------------------------------------------------------------------------
const replayGuard = core.guard("existing && (existing.authorId !== user.id")
const sealedGuard = core.guard("existing?.storageSnapshot")
assert(replayGuard.thenStatement.getText().includes("Changeset request key belongs to a different request.") &&
  flat(sealedGuard) === "if (existing?.storageSnapshot) return existing" && replayGuard.pos < sealedGuard.pos,
  "HubCore.ts: the request identity check must come before a stored changeset is returned")
prove("changeset request: a request key returns a stored changeset only to the same author, sandbox, title and requested parent", [
  bools("present sealed sameAuthor sameSandbox sameTitle sameParent"),
  def("conflict", "Bool", translate(replayGuard.expression, {
    existing: "present", "existing.authorId !== user.id": "(not sameAuthor)", "existing.sandboxId !== sb.id": "(not sameSandbox)",
    "existing.title !== (req.title.trim() || sb.branch)": "(not sameTitle)",
    "(existing.requestParentChangesetId ?? null) !== (req.parentChangesetId ?? null)": "(not sameParent)",
  })),
  def("replayed", "Bool", "(and (not conflict) " + translate(sealedGuard.expression, { "existing?.storageSnapshot": "(and present sealed)" }) + ")"),
], "true",
`(and (= replayed (and present sealed sameAuthor sameSandbox sameTitle sameParent))
      (= conflict (and present (not (and sameAuthor sameSandbox sameTitle sameParent))))
      (=> (not present) (and (not conflict) (not replayed))))`)

const parentGuard = core.guard('!parent || parent.status !== "merged" || !parent.landReceipt ||')
assert(ts.isBlock(parentGuard.parent) && ts.isIfStatement(parentGuard.parent.parent) &&
  parentGuard.parent.parent.expression.getText() === "cs.parentChangesetId" &&
  parentGuard.thenStatement.getText().includes("Merge the verified parent changeset first."),
  "HubCore.ts: the parent check must apply to stacked changesets only")
prove("stacked landing: a child lands only after its parent landed with a receipt for the very snapshot the child was stacked on", [
  bools("stacked hasParent parentMerged hasReceipt snapshotMatch"),
  def("blocked", "Bool", "(and stacked " + translate(parentGuard.expression, {
    parent: "hasParent", 'parent.status !== "merged"': "(not parentMerged)", "parent.landReceipt": "hasReceipt",
    "parent.storageSnapshot?.snapshotId !== cs.storageSnapshot.parentSnapshotId": "(not snapshotMatch)",
  }) + ")"),
], "true",
`(and (= blocked (and stacked (not (and hasParent parentMerged hasReceipt snapshotMatch))))
      (=> (not stacked) (not blocked))
      (=> (and stacked hasParent parentMerged hasReceipt snapshotMatch) (not blocked)))`)

// ---------------------------------------------------------------------------
// 7. Browser origin gates (worker/Auth.ts, worker/Router.ts). The Origin header
// is 0 when absent, 1 when it is this site and 2 when it is any other site.
// ---------------------------------------------------------------------------
const auth = source("worker/Auth.ts")
const router = source("worker/Router.ts")
const originGate = 'secFetchSite === "cross-site" || (origin !== null && origin !== url.origin)'
const browser = {
  'secFetchSite === "cross-site"': "cross", "origin !== null": "(distinct o 0)", "origin !== url.origin": "(distinct o 1)",
  'request.headers.get("origin") !== url.origin': "(distinct o 1)",
  'request.headers.get("sec-fetch-site") === "cross-site"': "cross",
  'request.headers.has("authorization")': "bearer", 'url.searchParams.has("token")': "tokenQuery",
  cookie: "hasCookie", person: "hasPerson",
  'request.headers.get("x-smithers-device-person") !== person': "(not deviceMatch)",
  'request.headers.get("content-type")?.split(";")[0] !== "application/json"': "(not json)",
}
const sessionGate = auth.guard(originGate)
const logoutGate = router.guard(originGate)
const personGate = auth.guard('request.headers.has("authorization") || url.searchParams.has("token")')
const agentGate = router.guard('!cookie || !person || request.headers.get("x-smithers-device-person") !== person')
assert(flat(sessionGate.thenStatement).includes("return null") && flat(personGate.thenStatement) === "return null" &&
  logoutGate.thenStatement.getText().includes("csrf_rejected") && agentGate.thenStatement.getText().includes('json({ code: "forbidden" }, 403)'),
  "Auth.ts, Router.ts: unexpected refusals behind the origin gates")
const gates = [
  ints("o"), bools("cross bearer tokenQuery hasCookie hasPerson deviceMatch json"),
  def("sessionRefused", "Bool", translate(sessionGate.expression, browser)),
  def("logoutRefused", "Bool", translate(logoutGate.expression, browser)),
  def("personRefused", "Bool", translate(personGate.expression, browser)),
  def("agentRefused", "Bool", translate(agentGate.expression, browser)),
]
const anyOrigin = "(<= 0 o 2)"
prove("origin gate: sign-out and token minting refuse exactly the same requests, and neither refuses a client that sends no browser headers",
  gates, anyOrigin,
  "(and (= sessionRefused logoutRefused) (= sessionRefused (or cross (= o 2))) (=> (and (not cross) (= o 0)) (not sessionRefused)))")
prove("person gate: whatever counts as a person at the keyboard also passes the session gate, names this site as its origin and carries no token",
  gates, anyOrigin,
  `(and (= (not personRefused) (and (= o 1) (not bearer) (not tokenQuery) (not cross)))
        (=> (not personRefused) (not sessionRefused))
        (=> (= o 0) (and personRefused (=> (not cross) (not sessionRefused)))))`)
prove("agent proxy: a forwarded request has a cookie, a matching device person, a JSON body and everything the person gate demands of its headers",
  gates, anyOrigin,
  `(and (= (not agentRefused) (and hasCookie hasPerson deviceMatch json (= o 1) (not cross) (not bearer)))
        (=> (and (not agentRefused) (not tokenQuery)) (not personRefused)))`)

// ---------------------------------------------------------------------------
// 8. Canary run history (src/canary/previous-run.mjs). Outcome 0 throws,
// 1 reports an incomplete history, 2 is first use, 3 returns the prior run ID.
// ---------------------------------------------------------------------------
const history = source("src/canary/previous-run.mjs")
const pageGuard = history.guard("!repo || !Array.isArray(runs)")
const noPrior = history.guard("!prior")
const truncated = history.guard("page.total_count > runs.length")
const badId = history.guard("!Number.isSafeInteger(prior.id)")
assert(ts.isBlock(noPrior.thenStatement) && noPrior.thenStatement.statements.length === 2 &&
  noPrior.thenStatement.statements[0] === truncated && flat(noPrior.thenStatement.statements[1]) === "return null" &&
  flat(truncated.thenStatement).startsWith("throw ") && flat(pageGuard.thenStatement).includes("throw ") && flat(badId.thenStatement).startsWith("throw ") &&
  pageGuard.pos < noPrior.pos && noPrior.pos < badId.pos, "previous-run.mjs: unexpected control flow")
const page = {
  repo: "hasRepo", "Array.isArray(runs)": "isList", "Number.isSafeInteger(page.total_count)": "wholeTotal",
  "page.total_count": "total", "runs.length": "listed", prior: "found",
  "Number.isSafeInteger(prior.id)": "wholeId", "prior.id": "id",
}
prove("canary history: first use is reported only when the listed runs are the whole history, and a prior run only by a positive whole ID", [
  ints("total listed id"), bools("hasRepo isList wholeTotal found wholeId"),
  def("outcome", "Int", "(ite " + translate(pageGuard.expression, page) + " 0 (ite " + translate(noPrior.expression, page) +
    " (ite " + translate(truncated.expression, page) + " 1 2) (ite " + translate(badId.expression, page) + " 0 3)))"),
], "(>= listed 0)",
`(and (= (= outcome 2) (and hasRepo isList wholeTotal (not found) (= total listed)))
      (= (= outcome 3) (and hasRepo isList wholeTotal (>= total listed) found wholeId (>= id 1)))
      (= (= outcome 1) (and hasRepo isList wholeTotal (not found) (> total listed)))
      (<= 0 outcome 3)
      (=> (< total listed) (= outcome 0)))`)

// ---------------------------------------------------------------------------
// 9. Hosted terminal input limits and its buffer for a viewer that is not yet
// listening (worker/HostedTerminal.ts).
// ---------------------------------------------------------------------------
const hosted = source("worker/HostedTerminal.ts")
const apiGuard = hosted.guard("this.#stopped || this.#driver !== userId")
const inputGuard = hosted.guard('parsed.type === "input" && (typeof parsed.data')
const frameGuard = hosted.guard('typeof event.data !== "string" || event.data.length > 1024 * 1024')
assert(flat(apiGuard.thenStatement) === "return false" && inputGuard.thenStatement.getText().includes("closeSocket(1009") &&
  frameGuard.thenStatement.getText().includes("closeSocket(1009") && frameGuard.pos < inputGuard.pos,
  "HostedTerminal.ts: unexpected input refusals")
const typed = {
  "this.#stopped": "stopped", "this.#driver !== userId": "(not driving)",
  'typeof data !== "string"': "(not isText)", "new TextEncoder().encode(data).byteLength": "bytes",
  'parsed.type === "input"': "isInput", 'typeof parsed.data !== "string"': "(not isText)",
  "new TextEncoder().encode(parsed.data).byteLength": "bytes",
  'typeof event.data !== "string"': "(not textFrame)", "event.data.length": "frameLength",
}
prove("terminal input: the API and the socket apply one byte limit, and accepted input fits the frame cap with 2,048 characters to spare", [
  ints("bytes frameLength"), bools("stopped driving isText isInput textFrame"),
  def("apiRefused", "Bool", translate(apiGuard.expression, typed)),
  def("inputRefused", "Bool", translate(inputGuard.expression, typed)),
  def("frameRefused", "Bool", translate(frameGuard.expression, typed)),
], "(and (>= bytes 0) (>= frameLength 0))",
`(and (=> (and (not stopped) driving isInput) (= apiRefused inputRefused))
      (= (not apiRefused) (and (not stopped) driving isText (<= bytes 1046528)))
      (= (not inputRefused) (or (not isInput) (and isText (<= bytes 1046528))))
      (= (not frameRefused) (and textFrame (<= frameLength 1048576)))
      (=> (and isInput isText textFrame (not inputRefused) (<= frameLength (+ bytes 2048))) (not frameRefused))
      (=> (not isInput) (not inputRefused)))`)

const queued = hosted.pick("pendingBytes +=", n => ts.isBinaryExpression(n) && n.operatorToken.getText() === "+=" && n.left.getText() === "pendingBytes")[0]
const queueGuard = hosted.guard("pendingBytes > 1024 * 1024")
hosted.exact("pendingBytes = 0")
assert(queued.pos < queueGuard.pos && queueGuard.thenStatement.getText().includes("closeSocket(1009") &&
  flat(queueGuard.thenStatement).endsWith("return }"), "HostedTerminal.ts: an overfull queue must close the socket and keep nothing")
prove("terminal queue: a viewer that is not yet listening holds at most one mebibyte and 16,384 frames", [
  ints("held frames size"), bools("isBytes isText"),
  def("after", "Int", "(+ held " + translate(queued.right, {
    "data instanceof Uint8Array": "isBytes", "data.byteLength": "size",
    'typeof data === "string"': "isText", "new TextEncoder().encode(data).byteLength": "size",
  }) + ")"),
  def("overflow", "Bool", translate(queueGuard.expression, { pendingBytes: "after" })),
], "(and (>= frames 0) (>= size 0) (>= held (* 64 frames)) (<= held 1048576))",
`(and (>= after (+ held 64))
      (= after (+ held 64 (ite (or isBytes isText) size 0)))
      (= (not overflow) (<= after 1048576))
      (=> (and (= held 0) (<= size 1048512)) (not overflow))
      (=> (not overflow) (and (<= after 1048576) (>= after (* 64 (+ frames 1))) (<= (+ frames 1) 16384))))`)

// ---------------------------------------------------------------------------
// 10. The native attach helper (infra/sandbox/smithers-terminal-attach.mjs)
// against the sizes the coordinator emits (worker/SandboxObject.ts) and the
// hosted default size (worker/HostedTerminal.ts).
// ---------------------------------------------------------------------------
const helper = source("infra/sandbox/smithers-terminal-attach.mjs")
const coordinator = source("worker/SandboxObject.ts")
const dimension = helper.init("dimension")
assert(ts.isArrowFunction(dimension) && dimension.parameters.map(p => p.name.getText()).join() === "n,max",
  "smithers-terminal-attach.mjs: dimension must take a size and its maximum")
const limits = { cols: new Set(), rows: new Set() }
for (const call of helper.pick("dimension calls", n => ts.isCallExpression(n) && n.expression.getText() === "dimension", 4)) {
  const axis = call.arguments[0].getText().endsWith("cols") ? "cols" : call.arguments[0].getText().endsWith("rows") ? "rows" : undefined
  assert(axis && ts.isNumericLiteral(call.arguments[1]), "smithers-terminal-attach.mjs: unexpected dimension call " + call.getText())
  limits[axis].add(literal(call.arguments[1]))
}
assert(limits.cols.size === 1 && limits.rows.size === 1, "smithers-terminal-attach.mjs: startup and resize must share their maximums")
const [maxCols, maxRows] = [[...limits.cols][0], [...limits.rows][0]]
assert(flat(helper.guard("!valid || !dimension(cols").thenStatement) === 'return finish("invalid_arguments")',
  "smithers-terminal-attach.mjs: a refused startup size must end the helper")
const fieldDefault = name => {
  const field = hosted.pick("field " + name, n => ts.isPropertyDeclaration(n) && n.name.getText() === name)[0]
  assert(field.initializer && ts.isNumericLiteral(field.initializer), "HostedTerminal.ts: " + name + " must default to a literal")
  return literal(field.initializer)
}
prove("terminal size: every size the coordinator can emit, and the hosted default, is one the native attach helper accepts", [
  reals("x y"), ints("k m"),
  def("accepted", "Bool", translate(dimension.body, { "Number.isSafeInteger(n)": "true", n: "n", max: "max" }), "(n Int) (max Int)"),
  def("cols", "Int", translate(coordinator.init("cols"), { "msg.cols": "x" })),
  def("rows", "Int", translate(coordinator.init("rows"), { "msg.rows": "y" })),
], "true",
`(and (= (accepted k m) (<= 1 k m))
      (accepted cols ${maxCols}) (accepted rows ${maxRows})
      (accepted ${fieldDefault("#cols")} ${maxCols}) (accepted ${fieldDefault("#rows")} ${maxRows})
      (not (accepted 0 ${maxCols})) (not (accepted (+ ${maxRows} 1) ${maxRows})))`)

const step = helper.pick("chunk step", n => ts.isBinaryExpression(n) && n.operatorToken.getText() === "+=" && n.left.getText() === "at")[0]
const chunk = translate(step.right)
helper.pick("chunk slice", n => ts.isCallExpression(n) && n.getText() === "bytes.subarray(at, at + " + step.right.getText() + ")")
helper.pick("output frame", n => ts.isPropertyAssignment(n) && n.name.getText() === "type" && n.initializer.getText() === '"output"')
// One output line is this envelope around the Base64 text, and a newline.
const envelope = String(JSON.stringify({ type: "output", data: "" }).length + 1)
const slowGuard = helper.guard("process.stdout.writableLength + Buffer.byteLength(line) > maxBuffered")
assert(flat(slowGuard.thenStatement) === 'return finish("slow_reader")', "smithers-terminal-attach.mjs: an overfull pipe must end as slow_reader")
const inputCap = translate(helper.exact("frame.data.length <= 90 * 1024")[0].right)
const lineCaps = [helper.exact("newline > 128 * 1024")[0], helper.exact("buffer.length > 128 * 1024")[0]].map(cap => translate(cap.right))
assert.equal(lineCaps[0], lineCaps[1], "smithers-terminal-attach.mjs: both line bounds must agree")
prove("attach helper: one output chunk always fits an empty pipe, and its Base64 text is also a legal input frame below the line bound", [
  ints("n held"),
  def("encoded", "Int", "(* 4 (div (+ n 2) 3))"),
  def("dropped", "Bool", translate(slowGuard.expression, {
    "process.stdout.writableLength": "held", "Buffer.byteLength(line)": "(+ encoded " + envelope + ")",
    maxBuffered: translate(helper.init("maxBuffered")),
  })),
], "(and (<= 0 n " + chunk + ") (>= held 0))",
`(and (=> (= held 0) (not dropped))
      (= (not dropped) (<= (+ held encoded ${envelope}) ${translate(helper.init("maxBuffered"))}))
      (<= encoded ${inputCap})
      (< (+ ${inputCap} ${envelope}) ${lineCaps[0]}))`)

assert.equal(checks.length, 20, "Expected exactly 20 formal proofs")
const results = execFileSync("z3", ["-in"], { input: checks.map(c => c.query).join("\n"), encoding: "utf8" }).trim().split(/\s+/)
assert.equal(results.length, checks.length * 2, results.join(" "))
for (const { name } of checks) {
  assert.equal(results.shift(), "sat", "Empty domain: " + name)
  assert.equal(results.shift(), "unsat", "Counterexample or unknown: " + name)
  console.log("proved", name)
}
