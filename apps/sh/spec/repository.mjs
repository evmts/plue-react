// Local proofs of CitC decisions. Each check reads the TypeScript AST and
// proves equality with a separate specification over the stated domain.
// Every listed outcome must actually be reachable before we ask for a
// counterexample. Assumes successful reads, well-formed records, safe integer
// arithmetic and the indicated operation's local scope. No scheduling model.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import ts from "typescript"

function parse(name) {
  const text = readFileSync(new URL("../worker/citc/" + name + ".ts", import.meta.url), "utf8")
  const file = ts.createSourceFile(name + ".ts", text, ts.ScriptTarget.Latest, true)
  assert.equal(file.parseDiagnostics.length, 0)
  return file
}
const hub = parse("Hub")
function all(root, predicate) {
  const found = []
  function visit(n) {
    if (predicate(n)) found.push(n)
    ts.forEachChild(n, visit)
  }
  visit(root)
  return found
}
function one(root, predicate, label) {
  const matches = all(root, predicate)
  assert.equal(matches.length, 1, "ambiguous or missing: " + label)
  return matches[0]
}
const variable = (root, name) => one(root, n => ts.isVariableDeclaration(n) && n.name.getText() === name, name).initializer
const field = (root, name) => one(root, n => ts.isPropertyAssignment(n) && n.name.getText() === name, name).initializer
const method = name => field(hub, name)
const statement = (root, prefix) => one(root, n => ts.isIfStatement(n) && n.expression.getText().startsWith(prefix), prefix)
const compact = n => n.getText().replace(/\s+/g, "")
function requireUse(root, text) {
  assert(compact(root).includes(text), "missing effect: " + text)
}

// Optional identities are positive integers, with zero denoting absence.
// Calls on strings and collections are abstracted as predicates on their
// results. No arithmetic, comparison or Boolean operator is an opaque atom.
const ops = { "===": "=", "!==": "distinct", "&&": "and", "||": "or", "+": "+", ">": ">", "<": "<", ">=": ">=", "<=": "<=" }
const literals = { maintainer: 1, contributor: 2, open: 1, put: 1, mkdir: 2, symlink: 3, tombstone: 4 }
function translate(n, env) {
  const t = x => translate(x, env)
  if (ts.isParenthesizedExpression(n) || ts.isNonNullExpression(n)) return t(n.expression)
  if (ts.isBinaryExpression(n)) {
    const op = n.operatorToken.getText()
    if (op === "??") return "(ite (= " + t(n.left) + " 0) " + t(n.right) + " " + t(n.left) + ")"
    assert(Object.hasOwn(ops, op), op)
    return "(" + ops[op] + " " + t(n.left) + " " + t(n.right) + ")"
  }
  if (ts.isConditionalExpression(n)) return "(ite " + t(n.condition) + " " + t(n.whenTrue) + " " + t(n.whenFalse) + ")"
  if (ts.isPrefixUnaryExpression(n) && n.operator === ts.SyntaxKind.ExclamationToken) return "(not " + t(n.operand) + ")"
  if (ts.isNumericLiteral(n)) return String(Number(n.text))
  if (ts.isStringLiteral(n)) {
    assert(Object.hasOwn(literals, n.text), n.text)
    return String(literals[n.text])
  }
  const text = n.getText()
  if (text === "undefined") return "0"
  if (text === "true" || text === "false") return text
  assert(Object.hasOwn(env, text), "unmodelled expression: " + text)
  return env[text]
}
function rejection(root, prefix, error, env) {
  const node = statement(root, prefix)
  assert(!node.elseStatement)
  const body = node.thenStatement
  if (ts.isBlock(body)) assert(body.statements.slice(0, -1).every(ts.isVariableStatement))
  const ret = ts.isBlock(body) ? body.statements.at(-1) : body
  assert(ts.isReturnStatement(ret) && compact(ret).startsWith("returnyield*Effect.fail(" + error + "("), prefix)
  return translate(node.expression, env)
}
const eq = (a, b) => "(= " + a + " " + b + ")"
const unless = (...bad) => "(not (or " + bad.join(" ") + "))"
const choose = (condition, yes, no) => "(ite " + condition + " " + yes + " " + no + ")"
const queries = []
function prove(name, integers, flags, domain, actual, expected, outcomes = ["true", "false"]) {
  const declare = (names, sort) => names.split(" ").filter(Boolean).map(x => "(declare-const " + x + " " + sort + ")")
  const query = [
    "(reset)", "(set-option :timeout 5000)", "(set-logic QF_LIA)",
    ...declare(integers, "Int"), ...declare(flags, "Bool"), "(assert " + domain + ")",
    ...outcomes.map(value => "(push) (assert " + eq(actual, value) + ") (check-sat) (pop)"),
    "(assert (not " + eq(actual, expected) + ")) (check-sat)",
  ].join("\n")
  queries.push({ name, query, outcomes })
}

const invalid = "newHubInvalidInputError"
const denied = "newHubPermissionError"
const conflict = "newHubConflictError"
const missing = "newHubNotFoundError"
const storage = "newHubStorageError"

// The actual precedence and all terminal values of the ref policy.
const writer = one(hub, n => ts.isFunctionDeclaration(n) && n.name.text === "canWriteRef", "ref policy")
const policy = { role: "role", ref: "ref", defaultBranch: "branch", "`refs/heads/${defaultBranch}`": "qualified",
  'ref.startsWith("stacks/")': "stack", "ref.startsWith(`stacks/${actor}/`)": "ownStack" }
function decision(stmts) {
  const [first, ...rest] = stmts
  if (ts.isReturnStatement(first)) {
    assert.equal(rest.length, 0)
    return translate(first.expression, policy)
  }
  assert(ts.isIfStatement(first) && !first.elseStatement)
  const branch = first.thenStatement
  return choose(translate(first.expression, policy), decision(ts.isBlock(branch) ? branch.statements : [branch]), decision(rest))
}
const canWrite = decision(writer.body.statements)
const refs = "(and (<= 1 role 3) (distinct branch qualified) (=> ownStack stack))"
prove("ref ownership and both spellings of the protected branch take precedence over general write rights",
  "role ref branch qualified", "ownStack stack", refs, canWrite,
  "(or (= role 1) (and (distinct ref branch) (distinct ref qualified) (or ownStack (and (not stack) (= role 2)))))")

const batch = method("getBlobsBatch")
const totals = { "sha256s.length": "count", totalBytes: "(+ prior size)",
  MAX_BATCH_BLOBS: translate(variable(hub, "MAX_BATCH_BLOBS"), {}) }
function product(n) {
  if (ts.isNumericLiteral(n)) return Number(n.text)
  assert(ts.isBinaryExpression(n) && n.operatorToken.getText() === "*")
  return product(n.left) * product(n.right)
}
totals.MAX_BATCH_BYTES = product(variable(hub, "MAX_BATCH_BYTES"))
requireUse(batch, "lettotalBytes=0")
requireUse(batch, "totalBytes+=bytes.byteLength")
requireUse(batch, "results.push({sha256:h,bytes})")
assert(statement(batch, "totalBytes").end <= compactPosition(batch, "results.push"))
function compactPosition(root, start) {
  return one(root, n => ts.isCallExpression(n) && n.getText().startsWith(start), start).pos
}
const admit = unless(rejection(batch, "sha256s.length", invalid, totals), rejection(batch, "totalBytes", invalid, totals))
prove("batch admission charges the current object against both remaining budgets",
  "count prior size", "", "(and (>= count 1) (<= 0 prior 8388608) (<= 0 size 16777216) (=> (= count 1) (= prior 0)))",
  admit, "(and (<= count 128) (<= size (- 8388608 prior)))")

const http = parse("Http")
const wire = one(http, n => ts.isFunctionDeclaration(n) && n.name.text === "encodeBatchResponse", "wire writer")
const increments = name => all(wire, n => ts.isBinaryExpression(n) && n.left.getText() === name && n.operatorToken.getText() === "+=")
  .map(n => translate(n.right, { "item.bytes.byteLength": "size" }))
requireUse(wire, "constout=newUint8Array(total)")
requireUse(wire, "view.setUint32(off,item.bytes.byteLength,true)")
requireUse(wire, "out.set(item.bytes,off)")
const advance = name => "(+ " + translate(variable(wire, name), {}) + " (* 68 priorCount) prior " + increments(name).join(" ") + ")"
prove("one BCH1 frame preserves exact cursor and allocation alignment including the header",
  "priorCount prior size", "", "(and (<= 0 priorCount 127) (>= prior 0) (>= size 0) (<= (+ prior size) 8388608))",
  choose(eq(advance("total"), advance("off")), advance("off"), "(- 1)"),
  "(+ 8 (* 68 (+ 1 priorCount)) prior size)", ["76", "144", "8397320"])

const commit = method("commit")
const guardEnv = { "input.expectedHeadCommitId": "expected", "existingRef?.commitId": "head", existingRef: "head",
  "input.sandboxScope": "scope", "input.baseCommitId": "base" }
const wrongHead = rejection(commit, "input.expectedHeadCommitId", conflict, guardEnv)
const wrongBase = rejection(commit, "(existingRef", conflict, guardEnv)
const parent = translate(variable(commit, "parentCommitId"), guardEnv)
requireUse(commit, "parentIds:parentCommitId!==undefined?[parentCommitId]:[]")
prove("head and base guards allow historical branch creation but never rewind an existing ref",
  "head base expected scope", "", "(and (>= head 0) (>= base 0) (>= expected 0) (>= scope 0))",
  choose(unless(wrongHead, wrongBase), parent, "(- 1)"),
  "(ite (or (and (> expected 0) (distinct head expected)) (and (> base 0) (distinct head base) (or (> scope 0) (> head 0)))) (- 1) (ite (> head 0) head base))",
  ["(- 1)", "0", "1"])

const env = { "sandbox.generation": "g", "input.expectedGeneration": "seen", "input.baseCommitId": "base",
  "mount.baseCommitId": "pin", "input.expectedHeadCommitId": "expected" }
const generation = rejection(commit, "sandbox.generation", "conflict", env)
const pin = rejection(commit, "mount.baseCommitId", "conflict", env)
const forkWrite = one(commit, n => ts.isBinaryExpression(n) && n.left.getText() === "forkPublication", "fork write").right
const assign = one(commit, n => ts.isBinaryExpression(n) && n.operatorToken.getText() === "=" && n.left.getText() === "acceptedGeneration", "accepted generation")
const receipt = one(field(forkWrite, "commitReceiptGenerations"), n => ts.isPropertyAssignment(n) && n.name.getText() === "[proof]", "proof generation")
const steps = [assign.right, field(forkWrite, "generation"), receipt.initializer].map(n => translate(n, env))
requireUse(commit, "sandboxGeneration:acceptedGeneration")
requireUse(commit, "forkPublication?{publication:forkPublication}")
prove("fresh scoped commit agrees on the response, durable generation and replay receipt",
  "g seen base pin expected", "", "(and (> g 0) (< g 9007199254740991) (>= seen 0) (> base 0) (> pin 0) (>= expected 0))",
  choose(unless(generation, pin), choose("(= " + steps.join(" ") + ")", steps[0], "(- 1)"), "0"),
  "(ite (and (= seen g) (= pin base) (or (= expected 0) (= expected pin))) (+ g 1) 0)", ["0", "2", "3"])

const filter = field(forkWrite, "overlay")
assert(ts.isCallExpression(filter) && filter.expression.getText() === "sandbox.overlay.filter" && filter.arguments.length === 1)
const keep = translate(filter.arguments[0].body, { "entry.repoId": "item", "input.repoId": "repo" })
const mapping = field(forkWrite, "mounts")
assert(ts.isCallExpression(mapping) && mapping.expression.getText() === "sandbox.mounts.map")
const change = mapping.arguments[0].body
assert(ts.isConditionalExpression(change))
assert.equal(compact(change.whenTrue), "{...m,baseCommitId:commit.commitId}")
assert.equal(compact(change.whenFalse), "m")
requireUse(commit, "sandbox?.mounts.find((m)=>m.repoId===input.repoId&&m.ref===input.targetRef)")
// Unique repository mounts: identity of the selected mount is equivalent to
// matching its repository. Check both the edit and the retained overlay.
const moves = translate(change.condition, { m: "item", mount: "repo" })
prove("committing one mount advances it and clears exactly its own pending edits",
  "item repo", "", "true", choose(moves, choose(keep, "3", "1"), choose(keep, "2", "0")), "(ite (= item repo) 1 2)", ["1", "2"])

const shared = variable(hub, "sharedMainPublication")
const sharedEnv = {
  targetRef: "target", "repo.defaultBranch": "branch", targetCommitId: "tip",
  "binding.sandboxId": "id", "`main-${repo.org}-${repo.name}`": "bindingId",
  raw: "record", "binding.isTrustedOwner(main.owner)": "trusted", "main.mounts.length": "count",
  mount: "(> count 0)", "mount.repoId": "mounted", "repo.id": "repo", "mount.ref": "ref",
  "main.overlay.length": "dirty", "yield* descendsFrom(repo.id, targetCommitId, mount.baseCommitId)": "lineage",
  "main.generation": "g",
}
const unsafe = ["targetRef", "raw", "!binding.isTrustedOwner", "!(yield* descendsFrom"].map(key => rejection(shared, key, "conflict", sharedEnv))
requireUse(shared, "key:binding.sandboxId,expectedJson:raw")
requireUse(shared, "mounts:[{...mount,baseCommitId:commit.commitId}]")
prove("a protected write checks the backing record, pin lineage and clean mount before advancing exactly once",
  "target branch tip id bindingId record count mounted repo ref dirty g", "trusted lineage",
  "(and (>= count 0) (>= dirty 0) (> g 0) (< g 9007199254740991) (>= tip 0) (>= record 0))",
  choose(unless(...unsafe), translate(field(shared, "generation"), sharedEnv), "0"),
  "(ite (and (= target branch ref) (> tip 0) (= id bindingId) (> record 0) trusted lineage (= count 1) (= mounted repo) (= dirty 0)) (+ g 1) 0)",
  ["0", "2", "3"])

const publish = variable(hub, "publishCommitAtomic")
const immutable = rejection(publish, "immutableRaw", storage, { immutableRaw: "stored", immutableJson: "candidate" })
const collision = rejection(publish, "!casOk", conflict, { casOk: "swapped" })
requireUse(publish, "namespace:NS_COMMIT,key:immutableKey,expectedJson:immutableRaw")
requireUse(publish, "namespace:NS_COMMIT,key:immutableKey,valueJson:immutableJson")
requireUse(publish, "namespace:NS_REF,key:refKey(params.repoId,params.targetRef),expectedJson:params.expectedRefRaw")
requireUse(publish, "returncommitRecord")
assert(statement(publish, "immutableRaw").end <= variable(publish, "casOk").pos)
prove("an immutable identity collision takes precedence over a publication race and exact replay remains admissible",
  "stored candidate", "swapped", "(and (>= stored 0) (> candidate 0))",
  choose(immutable, "500", choose(collision, "409", "201")),
  "(ite (or (= stored 0) (= stored candidate)) (ite swapped 201 409) 500)", ["201", "409", "500"])

const journal = statement(commit, "stack.repoId")
requireUse(journal, "commitIds:[...stack.commitIds,commitRecord.commitId]")
requireUse(journal, "meta.compareAndSwap(NS_STACK,stackKey(input.repoId,stack.stackId),sRaw,JSON.stringify(updated)")
assert(!journal.elseStatement)
prove("the append attempt is confined to the open stack at this exact repo and head",
  "repo other status target ref n", "", "(and (<= 1 status 3) (>= n 0))",
  choose(translate(journal.expression, { "stack.repoId": "repo", "input.repoId": "other", "stack.status": "status",
    "stack.headRef": "ref", "input.targetRef": "target" }), "(+ n 1)", "n"),
  "(ite (or (distinct repo other) (distinct status 1) (distinct ref target)) n (+ n 1))", ["0", "1"])

const rebase = method("rebaseStack")
const review = { "stack.status": "status", "stack.owner": "owner", "input.actor": "actor", role: "role",
  "currentBase.commitId": "head", "stack.baseCommitId": "base", "merged.ok": "clean", swapped: "swapped",
  "targetMain.commitId": "head" }
const noOp = statement(rebase, "currentBase.commitId")
assert.equal(compact(noOp.thenStatement), "returnstack")
const rebaseChecks = all(rebase, ts.isIfStatement)
assert.deepEqual(rebaseChecks.map(n => n.expression.getText().split(" ")[0]),
  ["stackRaw", "stack.status", "stack.owner", "currentBase.commitId", "stackHeadRaw", "!merged.ok", "!swapped"])
const closed = rejection(rebase, "stack.status", conflict, review)
const foreign = rejection(rebase, "stack.owner", denied, review)
const unchanged = translate(noOp.expression, review)
const dirty = rejection(rebase, "!merged.ok", conflict, review)
const lost = rejection(rebase, "!swapped", conflict, review)
requireUse(rebase, "parentIds:[currentBase.commitId]")
requireUse(rebase, "baseCommitId:currentBase.commitId,commitIds:[rebasedCommit.commitId]")
requireUse(rebase, "returnupdated")
prove("rebase distinguishes a closed review, a foreign editor, no change, a conflict and a recorded replacement",
  "role status owner actor head base", "clean swapped", "(and (<= 1 role 3) (<= 1 status 3))",
  choose(closed, "1", choose(foreign, "2", choose(unchanged, "3", choose(unless(dirty, lost), "5", "4")))),
  "(ite (= status 1) (ite (or (= role 1) (= owner actor)) (ite (distinct head base) (ite (and clean swapped) 5 4) 3) 2) 1)",
  ["1", "2", "3", "4", "5"])

const land = method("landStack")
const landing = { ...review, stackRaw: "record", targetMainRaw: "target" }
const landChecks = [["role", denied], ["stackRaw", missing], ["stack.status", conflict], ["targetMainRaw", missing], ["targetMain.commitId", conflict]]
assert.equal(all(land, ts.isIfStatement).length, landChecks.length)
requireUse(land, "parentIds:[targetMain.commitId]")
requireUse(land, "targetRef:stack.baseRef,expectedRefRaw:targetMainRaw")
requireUse(land, 'status:"landed"')
requireUse(land, "returnlandedCommit")
prove("landing proposes the observed parent only for a current, open review with an authorized maintainer",
  "role status record target head base", "", "(and (<= 1 role 3) (<= 1 status 3) (> head 0) (> base 0) (>= record 0) (>= target 0))",
  choose(unless(...landChecks.map(([key, error]) => rejection(land, key, error, landing))), "head", "0"),
  "(ite (and (= role status 1) (> record 0) (> target 0) (= head base)) base 0)", ["0", "1", "2"])

const fork = method("forkSandbox")
const forkEnv = { "input.expectedGeneration": "expected", "src.generation": "g", "input.includeDirty": "dirty",
  "input.independentRef": "independent", "input.actor": "actor", "src.owner": "owner",
  newSandboxId: "dest", "input.sourceSandboxId": "src", "canAccessSandbox(input.actor, src)": "(or guest (= actor owner))",
  "sourceRef.commitId": "tip", "m.baseCommitId": "pin" }
assert.equal(compact(variable(hub, "canAccessSandbox").body), "actor===sbx.owner||sbx.allowedActors.includes(actor)")
const forkAdmission = [
  rejection(fork, "!canAccessSandbox", denied, forkEnv),
  rejection(fork, "input.expectedGeneration", conflict, forkEnv),
  rejection(fork, "input.includeDirty === true && input.actor", denied, forkEnv),
  rejection(fork, "newSandboxId", conflict, forkEnv),
]
prove("fork admission preserves the source and reserves dirty inheritance for its owner at a matching generation",
  "owner actor src dest g expected", "guest dirty", "(and (> g 0) (>= expected 0))", unless(...forkAdmission),
  "(and (distinct src dest) (or (= actor owner) (and guest (not dirty))) (or (= expected 0) (= expected g)))")

const independent = one(fork, n => ts.isIfStatement(n) && n.expression.getText() === "input.independentRef === true" &&
  n.thenStatement.getText().includes("const sourceRefRaw"), "independent fork")
const stale = rejection(independent, "input.includeDirty", conflict, forkEnv)
const moved = one(independent, n => ts.isBinaryExpression(n) && n.left.getText() === "baseCommitId", "new fork base")
requireUse(fork, "forkBaseCommitId:baseCommitId")
requireUse(independent, "expectedJson:sourceRefRaw")
prove("clean independent forks follow a moved ref while dirty forks demand the original pin",
  "tip pin", "dirty independent", "(and (> tip 0) (> pin 0))",
  choose(translate(independent.expression, forkEnv), choose(stale, "0", translate(moved.right, forkEnv)), translate(variable(fork, "baseCommitId"), forkEnv)),
  "(ite (not independent) pin (ite (and dirty (distinct pin tip)) 0 tip))", ["0", "1", "2"])

const child = variable(fork, "forked")
requireUse(child, "overlay:[...inheritedOverlay]")
requireUse(fork, "valueJson:JSON.stringify(forked)")
const inherited = translate(variable(fork, "inheritedOverlay"), { ...forkEnv, "[]": "0", "src.overlay": "pending" })
prove("a new fork starts at generation one with the appropriate draft count for its mode",
  "pending", "dirty independent", "(>= pending 0)",
  choose(eq(translate(field(child, "generation"), {}), "1"), inherited, "(- 1)"),
  "(ite (or dirty (not independent)) pending 0)", ["0", "1", "5"])

const save = method("saveOverlay")
const saveEnv = { "existing.generation": "g", "input.expectedGeneration": "expected",
  "existing.owner": "owner", "input.actor": "actor", swapped: "swapped" }
const saveGuards = [rejection(save, "existing.owner", denied, saveEnv),
  rejection(save, "input.expectedGeneration", conflict, saveEnv), rejection(save, "!swapped", conflict, saveEnv)]
requireUse(save, "meta.compareAndSwap(NS_SANDBOX,input.sandboxId,raw,JSON.stringify(updated)")
requireUse(save, "returnupdated")
prove("a successful autosave advances once and a stale, foreign or racing attempt cannot report a new generation",
  "owner actor expected g", "swapped", "(and (> g 0) (< g 9007199254740991) (>= expected 0))",
  choose(unless(...saveGuards), translate(field(variable(save, "updated"), "generation"), saveEnv), "g"),
  "(ite (and (= owner actor) swapped (or (= expected 0) (= g expected))) (+ g 1) g)", ["1", "2", "5"])

const mountRights = translate(field(save, "writable"), { "input.sandboxScope": "scope", "prior?.writable": "writable",
  "canWriteRef(input.actor, role, repo.defaultBranch, m.ref)": canWrite })
requireUse(save, "mounts:validatedMounts")
prove("a delegated mount intersects previous permission with current branch rights after a role change",
  "role ref branch qualified scope", "ownStack stack writable", "(and " + refs + " (>= scope 0))", mountRights,
  "(and (or writable (= scope 0)) (or (= role 1) (and (distinct ref branch) (distinct ref qualified) (ite stack ownStack (= role 2)))))")

const validOp = translate(variable(save, "validOp"), { "entry.op": "op" })
const opRejected = rejection(save, "!validOp", invalid, { validOp })
const unmounted = rejection(save, "!mountedRepoSet", invalid, { "mountedRepoSet.has(entry.repoId)": "mounted" })
const fileOp = translate(one(save, n => ts.isIfStatement(n) && n.expression.getText() === 'entry.op === "put"', "file handling").expression, { "entry.op": "op" })
requireUse(save, "size:bytes.byteLength")
requireUse(save, "overlay:validatedOverlay")
prove("an overlay either rejects the operation, verifies its file bytes or takes the metadata-only path",
  "op", "mounted", "true", choose(unless(opRejected, unmounted), choose(fileOp, "2", "1"), "0"),
  "(ite (and mounted (<= 1 op 4)) (ite (= op 1) 2 1) 0)", ["0", "1", "2"])

const cache = method("registerPackageStore")
const insert = statement(cache, "!inserted")
const mismatch = rejection(insert, "prev?.manifestSha256", conflict, { "prev?.manifestSha256": "prev", manifestSha256: "digest" })
requireUse(cache, 'meta.put(NS_STORE,storeKey(input.manager,"latest"),recJson)')
requireUse(cache, "constinserted=yield*meta.createIfAbsent(NS_STORE,storeKey(input.manager,input.key),recJson,)")
assert(insert.end <= compactPosition(cache, 'meta.put(NS_STORE, storeKey(input.manager, "latest")'))
prove("only a fresh build or exact replay reaches package alias publication",
  "prev digest", "inserted", "(and (>= prev 0) (> digest 0))",
  unless("(and " + translate(insert.expression, { inserted: "inserted" }) + " " + mismatch + ")"),
  "(or inserted (= digest prev))")

const replica = method("syncFromPeer")
const remote = { "remoteCommit.commitId": "commit", "resolved.commitId": "tip", "remoteCommit.repoId": "source",
  "input.repoId": "repo", actualManifestSha: "received", "remoteCommit.manifestSha256": "promised" }
const identity = rejection(replica, "remoteCommit.commitId", storage, remote)
const content = rejection(replica, "actualManifestSha", storage, remote)
requireUse(replica, "constactualManifestSha=sha256Hex(manifestBytes)")
requireUse(replica, "objects.put(manifestBytes,remoteCommit.manifestSha256)")
assert(statement(replica, "actualManifestSha").end <= variable(replica, "entries").pos)
prove("peer metadata and transferred bytes must agree on repository, resolved commit and manifest before decode",
  "repo source commit tip received promised", "", "true", choose(identity, "1", choose(content, "2", "3")),
  "(ite (and (= repo source) (= tip commit)) (ite (= promised received) 3 2) 1)", ["1", "2", "3"])

const local = variable(replica, "locallyAuthorized")
assert.equal(compact(variable(replica, "accessExit")), "alreadyLocal?yield*Effect.exit(requireBlobReadAccess(input.actor,entry.sha256)):undefined")
const allowed = translate(local, { accessExit: "(ite present 1 0)", "Exit.isSuccess(accessExit)": "readable" })
const fetch = statement(replica, "!locallyAuthorized")
requireUse(fetch.thenStatement, "input.peer.getBlob(input.actor,entry.sha256)")
requireUse(fetch.thenStatement, "storeBlobWithGitOid(bytes,{expectedSha256:entry.sha256})")
requireUse(fetch.elseStatement, "objects.get(entry.sha256)")
prove("a local replica skips a peer read exactly for an existing object with a successful access check",
  "", "present readable", "true", translate(fetch.expression, { locallyAuthorized: allowed }), "(or (not present) (not readable))")

assert.equal(queries.length, 20)
const output = execFileSync("z3", ["-in"], { input: queries.map(q => q.query).join("\n"), encoding: "utf8" }).trim().split(/\s+/)
for (const { name, outcomes } of queries) {
  for (const value of outcomes) assert.equal(output.shift(), "sat", name + " unreachable outcome " + value)
  assert.equal(output.shift(), "unsat", "counterexample or unknown: " + name)
  console.log("proved " + name)
}
assert.equal(output.length, 0)
