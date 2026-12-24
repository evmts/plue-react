// Run with node --test live.test.mjs. Uses a real local HTTP server and Node child.
import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createServer } from "node:http"
import { gunzipSync, inflateSync, inflateRawSync, gzipSync, deflateSync, deflateRawSync } from "node:zlib"
import { test } from "node:test"
import { promisify } from "node:util"
import { compileRuntime, liveSources } from "./build.mjs"
import { cloudCommand, parseExecution } from "./cloud-run.mjs"

test("the published TypeScript matches every live program", () => {
  assert.equal(readFileSync(new URL("./site/live-sources.mjs", import.meta.url), "utf8"), liveSources())
})

test("Cloud runner downloads and executes the pinned browser artifact and rejects changed bytes", async t => {
  const bytes = (await compileRuntime(false)).outputFiles[0].contents
  const hash = createHash("sha256").update(bytes).digest("hex")
  const server = createServer((_request, response) => response.end(bytes))
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve))
  t.after(() => server.close())
  const cwd = mkdtempSync(join(tmpdir(), "flows-host-"))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const original = "Ada ' \" $HOME & 李"
  const run = async (digest, id = "simple-workflow", input = original) => {
    const command = cloudCommand({ id, input }, digest)
    assert.ok(!command.includes(input))
    const match = command.match(/^\/usr\/bin\/timeout 25s \/usr\/local\/bin\/node --input-type=module -e '([^']+)' ([a-f0-9]{64}) ([A-Za-z0-9+/=]+)$/)
    assert.ok(match)
    const code = match[1].replace("https://flows.smithers.sh", "http://127.0.0.1:" + server.address().port)
    const started = performance.now()
    const { stdout } = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", code, match[2], match[3]], { cwd })
    return parseExecution({ exitCode: 0, durationMs: performance.now() - started, output: stdout })
  }
  const input = original
  const receipt = await run(hash)
  assert.equal(receipt.result, "Hello, " + input + ".")
  assert.ok(receipt.durationMs > 0)
  const race = await run(hash, "race-first-to-settle")
  const [header, encoded] = race.result.split("\n")
  const format = header.split(" ")[0]
  const compressed = Buffer.from(encoded, "base64")
  const decoders = { gzip: gunzipSync, deflate: inflateSync, "deflate-raw": inflateRawSync }
  assert.equal(decoders[format](compressed).toString(), input)
  assert.equal(header, format + " · " + compressed.length + " bytes")
  assert.equal(race.lanes.filter(lane => lane === "Winner").length, 1)
  assert.equal(race.lanes[Object.keys(decoders).indexOf(format)], "Winner")
  const restored = await run(hash, "hedging-first-to-succeed", encoded)
  assert.equal(restored.result, original)
  const quorum = await run(hash, "quorum-k-of-n-join", JSON.stringify({ limitMs: 20, A: [25], B: [20], C: [10] }))
  assert.deepEqual(quorum.lanes, ["failed", "Quorum member", "Quorum member"])
  assert.equal(restored.lanes[Object.keys(decoders).indexOf(format)], "Winner")
  const SequenceReceipt = await run(hash, "sequence", "  Flows, C++, flows, R&D")
  assert.equal(SequenceReceipt.result, "?tag=flows&tag=c%2B%2B&tag=r%26d")
  const ParallelReceipt = await run(hash, "parallel", "{\"A\":\"alpha\",\"B\":\"bravo\",\"C\":\"charlie\"}")
  assert.equal(ParallelReceipt.result, "A  8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8\nB  f144a6907dc4284d1f9fe6a7d9b9ff53c02c1d07ba68f24d413d7ff7f757a782\nC  b9dd960c1753459a78115d3cb845a57d924b6877e805b08bd01086ccdf34433c")
  const BranchReceipt = await run(hash, "branch", "2028-02-29")
  assert.equal(BranchReceipt.result, "Tuesday, February 29, 2028")
  const LoopReceipt = await run(hash, "loop", "{\"draft\":\"We really just need clearer notes.\",\"limit\":4}")
  assert.deepEqual(LoopReceipt.rounds, ["5 words", "4 words"])
  assert.equal(LoopReceipt.exhausted, false)
  assert.equal(LoopReceipt.result, "Target met · 4 words\nWe need clearer notes.")
  const TaskReceipt = await run(hash, "task", "#4B73FF")
  assert.equal(TaskReceipt.result, "{\"red\":75,\"green\":115,\"blue\":255}")
  const OptionalStepReceipt = await run(hash, "optional-step", "{\"name\":\"Ada\",\"active\":true}")
  assert.equal(OptionalStepReceipt.result, "28 UTF-8 bytes\nJSON object · 2 keys")
  const TryCatchFinallyReceipt = await run(hash, "try-catch-finally", "Caf%C3%A9%20%ZZ")
  assert.equal(TryCatchFinallyReceipt.result, "Recovered · kept original: Caf%C3%A9%20%ZZ\nReader released once")
  const text = "Approve $HOME ' λ"
  const review = await run(hash, "human-approval", JSON.stringify({ text }))
  const { status, digest } = JSON.parse(review.result)
  assert.equal(status, "pending")
  for (const approved of [false, true]) {
    const decision = { digest, executionId: review.executionId, approved, comment: "Signed off" }
    const resumed = await run(hash, "human-approval", JSON.stringify({ text, decision }))
    assert.equal(resumed.executionId, review.executionId)
    assert.deepEqual(JSON.parse(resumed.result), { status: approved ? "approved" : "denied", digest, comment: decision.comment })
  }
  const issue = "Investigate checkout delays"
  const task = await run(hash, "human-task", JSON.stringify({ text: issue }))
  const answer = { owner: "Ada", priority: "high", hours: 4 }
  const submission = { executionId: task.executionId, digest: JSON.parse(task.result).digest, answer }
  const triaged = await run(hash, "human-task", JSON.stringify({ text: issue, submission }))
  assert.equal(triaged.executionId, task.executionId)
  assert.deepEqual(JSON.parse(triaged.result), { issue, ...answer })
  const topic = "build.ready"
  const wait = await run(hash, "wait-for-signal", JSON.stringify({ text: topic }))
  const delivery = { executionId: wait.executionId, digest: JSON.parse(wait.result).digest, topic, message: "Done λ" }
  const signaled = await run(hash, "wait-for-signal", JSON.stringify({ text: topic, delivery }))
  assert.equal(signaled.executionId, wait.executionId)
  assert.deepEqual(JSON.parse(signaled.result), { topic, message: delivery.message })
  const RetryWithBackoffReceipt = await run(hash, "retry-with-backoff", "{\"id\":\"r42\",\"entry\":\"Ready to deploy\",\"attempts\":4,\"deadlineMs\":1500}")
  assert.equal(RetryWithBackoffReceipt.result, "{\"version\":1}\n{\"id\":\"r42\",\"entry\":\"Ready to deploy\"}")
  const TimeoutAndFallbackReceipt = await run(hash, "timeout-and-fallback", "{\"from\":\"The quick brown fox jumps over the lazy dog\",\"to\":\"The quick red fox jumps over the lazy dog\",\"deadlineMs\":1}")
  assert.equal(TimeoutAndFallbackReceipt.result, "Timed out · comparison stopped\nEdit distance between 2 and 33")
  const SubflowReceipt = await run(hash, "subflow", "{\"child\":\"word-count\",\"text\":\"One small step for a new reader.\",\"wordsPerMinute\":120}")
  assert.match(SubflowReceipt.childExecutionId, /^[a-f0-9]{64}$/)
  assert.throws(() => parseExecution({ exitCode: 0, durationMs: 1,
    output: JSON.stringify({ ...SubflowReceipt, childExecutionId: SubflowReceipt.executionId }) }), /Invalid child/)
  assert.equal(SubflowReceipt.result, "7 words · 4 seconds")
  const ContinueAsNewReceipt = await run(hash, "continue-as-new", "[{\"id\":\"A\",\"units\":8},{\"id\":\"B\",\"units\":4},{\"id\":\"A\",\"units\":8},{\"id\":\"C\",\"units\":2}]")
  assert.equal(ContinueAsNewReceipt.result, "14 units · 3 unique shipments · 1 duplicate")
  const DurableTimerReceipt = await run(hash, "durable-timer", "{\"seconds\":1,\"message\":\"Take a break.\"}")
  assert.ok(DurableTimerReceipt.timer.firedAt >= DurableTimerReceipt.timer.until)
  assert.throws(() => parseExecution({ exitCode: 0, durationMs: 1,
    output: JSON.stringify({ ...DurableTimerReceipt, timer: { until: 1000, firedAt: 999 } }) }), /Invalid timer/)
  assert.equal(DurableTimerReceipt.result, "Take a break.")
  const DurableMemoryReceipt = await run(hash, "durable-memory", "{\"scope\":\"docs\",\"draft\":\"One step at a time.\"}")
  assert.equal(DurableMemoryReceipt.result, "docs · 5 words\nPrevious best · none\nSaved best · 5")
  const recalled = await run(hash, "durable-memory", JSON.stringify({ scope: "docs", draft: "Next" }))
  assert.notEqual(recalled.executionId, DurableMemoryReceipt.executionId)
  assert.equal(recalled.result, "docs · 1 word\nPrevious best · 5\nSaved best · 5")
  const IdempotentSideEffectsReceipt = await run(hash, "idempotent-side-effects", "{\"id\":\"guide\",\"url\":\"https://smithers.sh/\",\"action\":\"save\"}")
  assert.equal(IdempotentSideEffectsReceipt.result, "bookmark/guide · saved\nhttps://smithers.sh/")
  const bookmark = action => run(hash, "idempotent-side-effects",
    JSON.stringify({ id: "guide", url: "https://smithers.sh/", action }))
  assert.equal((await bookmark("save")).result, IdempotentSideEffectsReceipt.result)
  const reversed = await bookmark("undo")
  assert.equal(reversed.result, "bookmark/guide · undone\nhttps://smithers.sh/")
  assert.equal((await bookmark("save")).result, reversed.result)
  await assert.rejects(run("0".repeat(64)), /Bundle changed/)
  assert.throws(() => parseExecution({ exitCode: 1, output: "private diagnostic" }), /Cloud execution failed/)
  assert.throws(() => parseExecution({ exitCode: 0, output: "{}", durationMs: 1 }), /Invalid Cloud result/)
})

async function exported(name, slug) {
  const { exportTypeScript } = await import("./site/codegen.mjs")
  const { patternFlow } = await import("./site/patterns.mjs")
  const contents = exportTypeScript(patternFlow({ name }))
  assert.equal(contents, readFileSync(new URL("./live/" + slug + ".ts", import.meta.url), "utf8"))
  return compileProgram(contents)
}

async function compileProgram(contents) {
  const { build } = await import("esbuild")
  const { default: vibelang } = await import("vibelang-unplugin/esbuild")
  const { fileURLToPath } = await import("node:url")
  const output = await build({
    stdin: { contents, loader: "ts", resolveDir: fileURLToPath(new URL(".", import.meta.url)) },
    plugins: [vibelang({ root: fileURLToPath(new URL("../../packages/smithers/flows/engine/", import.meta.url)) })],
    write: false, bundle: true, minify: true, platform: "browser", format: "esm"
  })
  const { run } = await import("data:text/javascript;base64," + Buffer.from(output.outputFiles[0].contents).toString("base64"))
  return run
}

test("the exported Race program propagates a real compression limit failure", async () => {
  const run = await exported("Race (first to settle)", "race-first-to-settle")
  await assert.rejects(run("first failure", undefined, 1), error => /byte limit/.test(String(error)))
})

test("Hedging accepts each actual archive type and refuses invalid, oversized or non-UTF-8 data", async () => {
  const run = await exported("Hedging (first to succeed)", "hedging-first-to-succeed")
  const text = "\ufeffHello λ 👋\n"
  for (const [i, compress] of [gzipSync, deflateSync, deflateRawSync].entries()) {
    const receipt = await run(compress(text).toString("base64"))
    assert.equal(receipt.result, text)
    assert.equal(receipt.lanes[i], "Winner")
    assert.equal(receipt.lanes.filter(lane => lane === "Winner").length, 1)
  }
  for (const data of ["%", gzipSync("a".repeat(3073)).toString("base64"), gzipSync(Buffer.from([255])).toString("base64")]) {
    await assert.rejects(run(data), error => /decoder/.test(String(error)))
  }
})

test("Quorum accepts two measurements, honors the p95 boundary and stops on two failures", async () => {
  const run = await exported("Quorum (k-of-n join)", "quorum-k-of-n-join")
  const samples = { limitMs: 100, A: [101], B: [101, ...Array(19).fill(100)], C: [99] }
  const receipt = await run(JSON.stringify(samples))
  assert.deepEqual(receipt.lanes, ["failed", "Quorum member", "Quorum member"])
  assert.match(receipt.result, /B · 100 ms from 20 samples/)
  assert.match(receipt.result, /C · 99 ms from 1 sample$/)
  const allPass = await run(JSON.stringify({ ...samples, A: [42] }))
  assert.equal(allPass.lanes.filter(value => value === "Quorum member").length, 2)
  await assert.rejects(run(JSON.stringify({ ...samples, C: [101] })), error => /Quorum impossible/.test(String(error)))
  for (const A of [[], [-1], ["100"], Array(501).fill(1)]) await assert.rejects(run(JSON.stringify({ ...samples, A })))
})

test("Sequence · only distinct normalized tags reach the encoder", async () => {
  const run = await exported("Sequence", "sequence")
  const receipt = await run(" A, a, , ice cream, ?&=, Β, β ")
  assert.deepEqual([...new URLSearchParams(receipt.result)], [["tag", "a"], ["tag", "ice cream"], ["tag", "?&="], ["tag", "β"]])
  await assert.rejects(run(", ,"), error => /at least one tag/.test(String(error)))
})

test("Parallel · checksums agree with Node across Unicode, empty and duplicate inputs", async () => {
  const run = await exported("Parallel", "parallel")
  const strings = { A: "λ", B: "", C: "λ" }
  const { lanes, result } = await run(JSON.stringify(strings))
  assert.equal(result, Object.entries(strings).map(([key, text]) =>
    key + "  " + createHash("sha256").update(text).digest("hex")).join("\n"))
  assert.deepEqual(lanes.map(line => line.split(" · ")[0]), ["2 bytes", "0 bytes", "2 bytes"])
  await assert.rejects(run(JSON.stringify({ A: "a", B: "b" })))
})

test("Branch · nonexistent dates and malformed input reach only the diagnostics path", async () => {
  const run = await exported("Branch", "branch")
  const leap = await run("2000-02-29")
  assert.equal(leap.branch, 0)
  assert.equal(leap.result, "Tuesday, February 29, 2000")
  for (const date of ["1900-02-29", "2024-04-31", "2025-13-01", "2026-01-00"]) {
    const invalid = await run(date)
    assert.equal(invalid.branch, 1)
    assert.match(invalid.result, /calendar/)
  }
  assert.equal((await run("July")).result, "Use YYYY-MM-DD.")
  assert.throws(() => parseExecution({ exitCode: 0, durationMs: 1,
    output: JSON.stringify({ ...leap, branch: -1 }) }), /Invalid branch/)
})

test("Loop · short drafts exit early and longer drafts exhaust exactly three rounds", async () => {
  const run = await exported("Loop", "loop")
  const short = await run(JSON.stringify({ draft: "Very clear", limit: 2 }))
  assert.deepEqual(short.rounds, ["2 words"])
  assert.match(short.result, /Very clear$/)
  const long = await run(JSON.stringify({ draft: "very just really basically clear", limit: 1 }))
  assert.deepEqual(long.rounds, ["4 words", "3 words", "2 words"])
  assert.equal(long.result, "Limit reached · 2 words\nbasically clear")
  assert.equal(long.exhausted, true)
  await assert.rejects(run(JSON.stringify({ draft: "clear", limit: 0 })))
})

test("Task · typed byte fields survive the planned bind and malformed colors fail", async () => {
  const run = await exported("Task", "task")
  for (const [text, rgb] of [["#000000", [0, 0, 0]], ["#ff0040", [255, 0, 64]], ["#FFFFFF", [255, 255, 255]]]) {
    const { red, green, blue } = JSON.parse((await run(text)).result)
    assert.deepEqual([red, green, blue], rgb)
  }
  for (const invalid of ["#fff", "red", "#12345678", "#fg0000"]) {
    await assert.rejects(run(invalid), error => /six hexadecimal digits/.test(String(error)))
  }
})

test("Optional step · parse failure leaves the required byte count intact", async () => {
  const run = await exported("Optional step", "optional-step")
  assert.equal((await run("Ω")).result, "2 UTF-8 bytes\nOptional analysis unavailable · invalid JSON")
  assert.equal((await run("null")).result, "4 UTF-8 bytes\nJSON null")
  assert.equal((await run("[1,2,3]")).result, "7 UTF-8 bytes\nJSON array · 3 items")
  assert.equal((await run("false")).result, "5 UTF-8 bytes\nJSON boolean")
  await assert.rejects(run("a".repeat(2049)))
})

test("Try / Catch / Finally · valid, malformed and concurrent inputs release separate readers", async () => {
  const run = await exported("Try / Catch / Finally", "try-catch-finally")
  const inputs = ["Caf%C3%A9", "100%", "%E0%A4", "λ%20x", "a+b"]
  const receipts = await Promise.all(inputs.map(text => run(text)))
  assert.deepEqual(receipts.map(r => r.result.split("\n")[0]), [
    "Decoded · Café", "Recovered · kept original: 100%", "Recovered · kept original: %E0%A4",
    "Decoded · λ x", "Decoded · a+b"
  ])
  for (const r of receipts) assert.match(r.result, /\nReader released once$/)
  assert.equal(new Set(receipts.map(r => r.executionId)).size, inputs.length)
  await assert.rejects(run("X".repeat(2049)))
})

test("Human approval · the exported task suspends and binds the answer to the text and execution", async () => {
  const run = await exported("Human approval", "human-approval")
  const text = "∆ release\n\n"
  const receipt = await run(JSON.stringify({ text }))
  const { status, digest } = JSON.parse(receipt.result)
  assert.equal(status, "pending")
  const decision = { executionId: receipt.executionId, digest, approved: false, comment: "Please revise" }
  const reply = await run(JSON.stringify({ text, decision }))
  assert.equal(reply.executionId, receipt.executionId)
  assert.deepEqual(JSON.parse(reply.result), { status: "denied", digest, comment: "Please revise" })
  await assert.rejects(run(JSON.stringify({ text: text.trim(), decision })), /different proposal/)
  await assert.rejects(run(JSON.stringify({ text, decision: { ...decision, executionId: crypto.randomUUID() } })), /different proposal/)
  await assert.rejects(run(JSON.stringify({ text, decision: { ...decision, approved: "false" } })))
  await assert.rejects(run(JSON.stringify({ text, decision: { ...decision, comment: "a".repeat(129) } })))
  for (const invalid of [" ", "a".repeat(481)]) await assert.rejects(run(JSON.stringify({ text: invalid })))
})

test("Human task · invalid fields cannot answer another issue or produce a typed receipt", async () => {
  const run = await exported("Human task", "human-task")
  const text = "Check Δ"
  const { executionId, result } = await run(JSON.stringify({ text }))
  const { status, digest, schema } = JSON.parse(result)
  assert.equal(status, "pending")
  assert.deepEqual(schema.required, ["owner", "priority", "hours"])
  const submit = (answer, issue = text) => run(JSON.stringify({ text: issue, submission: { executionId, digest, answer } }))
  const answer = { owner: "Lee", priority: "low", hours: 1 }
  for (const change of [
    { owner: " " }, { owner: "x".repeat(61) }, { hours: 1.5 }, { hours: 0 }, { hours: 41 }, { hours: "4" },
    { priority: "unknown" }, { priority: undefined }, { private: "extra" }
  ]) await assert.rejects(submit({ ...answer, ...change }))
  await assert.rejects(submit(answer, text + "!"), /different task/)
  for (const priority of schema.properties.priority.enum) {
    const valid = { ...answer, priority, hours: 40 }
    const receipt = await submit(valid)
    assert.equal(receipt.executionId, executionId)
    assert.deepEqual(JSON.parse(receipt.result), { issue: text, ...valid })
  }
})

test("Wait for signal · only the deferred for this execution and topic resolves", async () => {
  const run = await exported("Wait for signal", "wait-for-signal")
  const text = "release_1.ready"
  const { executionId, result } = await run(JSON.stringify({ text }))
  const { status, digest } = JSON.parse(result)
  assert.equal(status, "pending")
  const delivery = { executionId, digest, topic: text, message: "✓" }
  const resume = changes => run(JSON.stringify({ text, delivery: { ...delivery, ...changes } }))
  for (const invalid of [{ topic: "other" }, { executionId: crypto.randomUUID() }, { digest: "bad" }]) {
    await assert.rejects(resume(invalid), /Unmatched signal/)
  }
  await assert.rejects(resume({ message: " " }))
  await assert.rejects(resume({ message: "x".repeat(481) }))
  await assert.rejects(run(JSON.stringify({ text: "invalid topic" })))
  const receipt = await resume({})
  assert.equal(receipt.executionId, executionId)
  assert.deepEqual(JSON.parse(receipt.result), { topic: text, message: delivery.message })
})

test("Retry with backoff · contention backs off, stops at budget or deadline and rejects invalid entries immediately", async () => {
  const run = await exported("Retry with backoff", "retry-with-backoff")
  const start = patch => run(JSON.stringify({id:"event", entry:"Ready\n✓", attempts:5, deadlineMs:2000, ...patch}))
  const written = await start({})
  assert.deepEqual(written.result.split("\n").map(line => JSON.parse(line)), [{version:1},{id:"event",entry:"Ready\n✓"}])
  assert.match(written.rounds[0], /busy/)
  assert.match(written.rounds.at(-1), /written/)
  assert.equal(written.exhausted, false)
  written.attempts.forEach(({id,ms}, i, all) => {
    assert.equal(id, "event")
    if (i) assert.ok(ms - all[i-1].ms >= 25 * 2 ** (i-1))
  })
  const budget = await start({attempts:1})
  assert.equal(budget.result, "Attempts exhausted")
  assert.equal(budget.rounds.length, 1)
  const late = await start({deadlineMs:10})
  assert.equal(late.result, "Deadline reached")
  assert.equal(late.rounds.length, 1)
  const invalid = await start({entry:" "})
  assert.equal(invalid.result, "Blank entry")
  assert.equal(invalid.rounds.length, 1)
  await assert.rejects(start({attempts:6}))
  await assert.rejects(start({deadlineMs:-5}))
})

test("Timeout and fallback · cancellation releases scratch rows before bounded fallback and distances handle code points", async () => {
  const run = await exported("Timeout and fallback", "timeout-and-fallback")
  const compare = (from, to, deadlineMs) => run(JSON.stringify({from, to, deadlineMs}))
  for (const [a,b,n] of [["kitten","sitting",3], ["","🌏",1], ["ba","ab",2], ["😀","😎",1], ["a","a",0]]) {
    const r = await compare(a,b,1000)
    assert.equal(r.branch, 0)
    assert.equal(r.result, "Exact edit distance · " + n)
  }
  const slow = await compare("abcdefgh".repeat(48), "abcdefgh".repeat(48) + "XYZ", 1)
  assert.equal(slow.branch, 1)
  assert.equal(slow.result, "Timed out · comparison stopped\nEdit distance between 3 and 3")
  const different = await compare("AB".repeat(80), "BA".repeat(80), 1)
  assert.equal(different.result, "Timed out · comparison stopped\nEdit distance between 1 and 160")
  for (let n = 1; n <= 24; n++) {
    const a = "dog🐕".repeat(n + 20)
    const b = "dog🐕".repeat(n + 10)
    const exact = await compare(a, b, 1000)
    const capped = await compare(a, b, 1)
    assert.equal(exact.branch, 0)
    assert.equal(capped.branch, 1)
    const value = Number(exact.result.split(" ").at(-1))
    const [low, high] = capped.result.match(/[0-9]+/g).map(Number)
    assert.equal(value, 40)
    assert.ok(low <= value && value <= high)
  }
  await assert.rejects(compare("a","b",0))
  await assert.rejects(compare("a".repeat(601),"b",10))
})

test("Subflow · the parent reuses a separate recorded execution and keeps the rate private", async () => {
  const run = await exported("Subflow", "subflow")
  const article = { child: "word-count", text: "Café, tea & 42. ✨", wordsPerMinute: 60 }
  const first = await run(JSON.stringify(article))
  assert.equal(first.result, "3 words · 3 seconds")
  assert.notEqual(first.executionId, first.childExecutionId)
  assert.match(first.childExecutionId, /^[a-f0-9]{64}$/)
  const second = await run(JSON.stringify({ ...article, wordsPerMinute: 180 }))
  assert.equal(second.result, "3 words · 1 second")
  assert.notEqual(second.childExecutionId, first.childExecutionId)
  await assert.rejects(run(JSON.stringify({ ...article, child: "other" })))
  await assert.rejects(run(JSON.stringify({ ...article, wordsPerMinute: 0 })))
})

test("Continue-as-new · fresh executions advance the cursor, reject conflicts and discard caller-supplied state", async () => {
  const run = await exported("Continue-as-new", "continue-as-new")
  const record = (id, units = 1) => ({ id, units })
  const start = entries => run(JSON.stringify(entries))
  const all = await start(Array.from({length:16}, (_,i) => record("id-" + (i % 5))))
  assert.equal(all.rounds.length, 8)
  assert.equal(new Set(all.rounds.map(line => line.split(" · ")[0])).size, 8)
  assert.equal(all.rounds[0].split(" · ")[0], all.executionId)
  all.rounds.forEach((line, i) => assert.ok(line.includes("cursor " + ((i + 1) * 2) + " · ")))
  assert.equal(all.result, "5 units · 5 unique shipments · 11 duplicates")
  const odd = await start([record("A",4),record("B",2),record("C",3)])
  assert.equal(odd.result, "9 units · 3 unique shipments · 0 duplicates")
  assert.equal(odd.rounds.length, 2)
  assert.equal((await start([record("X")])).result, "1 unit · 1 unique shipment · 0 duplicates")
  await assert.rejects(start([record("A"),record("B"),record("A",7)]))
  await assert.rejects(start({cursor:2,remaining:[]}))
  await assert.rejects(start([]))
  await assert.rejects(start(Array(17).fill(record("Y"))))
  await assert.rejects(start([record("Z",-1)]))
})

test("Durable timer · recorded deadlines survive a fresh host, expired waits and interruption", async () => {
  const run = await exported("Durable timer", "durable-timer")
  const executionId = crypto.randomUUID()
  const until = Date.now() + 180
  const wake = JSON.stringify({ until, executionId, message:"Open the window" })
  const fired = await run(wake)
  assert.equal(fired.executionId, executionId)
  assert.equal(fired.result, "Open the window")
  assert.equal(fired.timer.until, until)
  assert.ok(fired.timer.firedAt >= until)
  const expired = await run(wake)
  assert.equal(expired.timer.until, until)
  assert.equal(expired.executionId, executionId)
  const abort = new AbortController()
  const interrupted = run('{"seconds":60,"message":"Never"}', abort.signal)
  setTimeout(() => abort.abort(), 50)
  await assert.rejects(interrupted)
  for (const seconds of [0,-1,0.1,86401]) await assert.rejects(run(JSON.stringify({seconds,message:"Invalid"})))
  await assert.rejects(run(JSON.stringify({until, message:"No identity"})))
  await assert.rejects(run(JSON.stringify({until, executionId, seconds:1, message:"Ambiguous"})))
})

test("Durable memory · retains only measured counts within each notebook", async () => {
  const run = await exported("Durable memory", "durable-memory")
  const dir = mkdtempSync(join(tmpdir(), "flows-notebook-"))
  try {
    const measure = (draft, scope = "news") => run(JSON.stringify({ draft, scope, best: 900 }), undefined, dir)
    const first = await measure("one two three")
    const second = await measure("one")
    assert.notEqual(first.executionId, second.executionId)
    assert.equal(second.result, "news · 1 word\nPrevious best · 3\nSaved best · 3")
    assert.match((await measure("one", "journal")).result, /Previous best · none/)
    await assert.rejects(measure("bad", "../docs"))
    await assert.rejects(measure("!?"))
    await Promise.all([measure("one two three four five"), measure("one two three four")])
    assert.match((await measure("unchanged")).result, /Previous best · 5/)
    assert.ok(!readFileSync(join(dir, ".smithers-draft-counts.sqlite")).includes("unchanged"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("Idempotent side effects · adopts previous writes, rejects conflicting edits and never resurrects an undone bookmark", async () => {
  const run = await exported("Idempotent side effects", "idempotent-side-effects")
  const dir = mkdtempSync(join(tmpdir(), "flows-bookmarks-"))
  try {
    const invoke = (action, url = "https://example.org", id = "notes") =>
      run(JSON.stringify({ action, id, url }), undefined, dir)
    await assert.rejects(invoke("undo"))
    for (const url of ["javascript:alert(1)", "file:///etc", "https://name:pass@example.org"]) {
      await assert.rejects(invoke("save", url))
    }
    const writes = await Promise.all([invoke("save"), invoke("save")])
    assert.notEqual(writes[0].executionId, writes[1].executionId)
    assert.equal(writes[0].result, writes[1].result)
    await assert.rejects(invoke("save", "https://example.com"))
    await assert.rejects(invoke("undo", "https://example.com"))
    const { DatabaseSync } = await import("node:sqlite")
    const read = () => {
      const db = new DatabaseSync(join(dir, ".smithers-bookmarks.sqlite"))
      try {
        return ["bookmarks", "receipts"].map(table => db.prepare("SELECT COUNT(*) AS n FROM " + table).get().n)
      } finally { db.close() }
    }
    assert.deepEqual(read(), [1, 1])
    assert.match((await invoke("undo")).result, /undone/)
    assert.match((await invoke("undo")).result, /undone/)
    assert.match((await invoke("save")).result, /undone/)
    assert.deepEqual(read(), [0, 2])
    assert.match((await invoke("save", "https://example.org", "other")).result, /saved/)
    assert.deepEqual(read(), [1, 3])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("edited TypeScript runs on Smithers, resolves actual values and stops on denial", async () => {
  const { exportTypeScript } = await import("./site/codegen.mjs")
  const { block } = await import("./site/flow.mjs")
  const flow = {
    name: "Schema",
    trigger: block("manual", "Start", { inputs: [{ key: "repo", label: "Repository" }] }),
    steps: [
      block("parallel", "Collect", { key: "facts", lists: [
        [block("tool", "Read", { text: "Get {{repo}}" })],
        [block("tool", "Read", { text: "Inspect {{input}}" })]
      ] }),
      block("approve", "Confirm", { text: "Publish {{facts}}?" }),
      block("output", "Publish", { text: "Send {{facts}}" })
    ]
  }
  const run = await compileProgram(exportTypeScript(flow) + `
    import { Interpreter } from "@smthrs/flow"
    import { FlowEngine } from "@smthrs/engine"
    import * as Effect from "effect/Effect"
    import * as Layer from "effect/Layer"
    import * as Digest from "effect/crypto/Digest"
    import * as SecureRandom from "effect/crypto/SecureRandom"
    export async function run(approved) {
      const log = []
      const actions = Layer.mergeAll(
        Read.toLayer(({ instruction }) => Effect.succeed(instruction)),
        Read2.toLayer(({ instruction }) => Effect.succeed(instruction)),
        CollectJoin.toLayer(({ results }) => Effect.succeed(results.a + " + " + results.b)),
        Confirm.toLayer(({ request }) => Effect.sync(() => { log.push(request); return { approved } })),
        Publish.toLayer(({ instruction }) => Effect.sync(() => { log.push(instruction); return instruction }))
      )
      const runtime = Interpreter.layerWithImplementations(Schema2, actions).pipe(
        Layer.provideMerge(FlowEngine.layerMemory),
        Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
      )
      const result = await Effect.runPromise(Schema2.execute({ input: "diff", repo: "demo" },
        { executionId: crypto.randomUUID() }).pipe(Effect.provide(runtime), Effect.match({
          onSuccess: output => ({ output }), onFailure: error => ({ error })
        })))
      return { log, ...result }
    }
  `)
  const question = "Publish Get demo + Inspect diff?"
  const sent = "Send Get demo + Inspect diff"
  assert.deepEqual(await run(false), { log: [question], error: "Approval declined." })
  assert.deepEqual(await run(true), { log: [question, sent], output: sent })
})

const engineering = [
  ["Sidecar shadow", "sidecar-shadow", /Primary retained/],
  ["Launch readiness", "launch-readiness", /Hold\nNext: install/],
  ["Work overlap", "work-overlap", /Share context/],
  ["Classify active projects", "active-projects", /maintained/],
  ["VibeLang dialect lab", "vibelang-dialect", /Net tokens saved: 30/]
]
test("engineering patterns execute their exported TypeScript, reject malformed inputs and cancel", async () => {
  const { definitions } = await import("./site/live-request.mjs")
  for (const [name, id, match] of engineering) {
    const run = await exported(name, id)
    const { sample } = definitions.find(d => d.id === id)
    assert.match((await run(sample)).result, match)
    await assert.rejects(run("{}"))
    await assert.rejects(run(sample, AbortSignal.abort()))
  }
})

test("engineering patterns fuzz seeded decisions and adversarial evidence through the bundled engine", async () => {
  const bytes = (await compileRuntime(false)).outputFiles[0].contents
  const { runCatalog } = await import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64"))
  const run = async (id, data) => (await runCatalog(id, JSON.stringify(data))).result
  let seed = 0x9e3779b9
  const random = () => (seed = (Math.imul(1664525, seed) + 1013904223) >>> 0)
  const bit = () => random() > 2147483647
  for (let i = 0; i < 80; i++) {
    const word = random().toString(36) + (bit() ? " Å" : " '+<>")
    const fault = bit()
    const side = await run("sidecar-shadow", { input: word, expected: word, primary: { name: "p", operation: "trim" },
      shadow: { name: "s", operation: "recorded", input: fault ? "other" : word, output: word } })
    assert.ok(side.startsWith("Primary retained: " + JSON.stringify(word) + "\n"))
    assert.equal(side.includes("No comparison"), fault)
    const faster = 997 + random() % 5
    const checks = ["ci", "install", "replay"].map(name => ({ name, state: "passed", revision: word }))
    const stale = bit(), failed = bit()
    if (stale) checks[0].revision = "old"
    if (failed) checks.push({ name: "install", state: "failed", revision: word })
    const gate = await run("launch-readiness", { revision: word, checks, audience: "public",
      benchmark: { revision: word, total: 1000, faster } })
    assert.equal(gate.includes("Ready for review"), !failed && !stale && (faster === 999 || faster === 1000))
    const current = { repo: "one", id: "a", goal: "goal", files: [word], family: "team" }
    const family = bit(), remote = bit(), shared = bit(), closed = bit()
    const work = [{ ...current, family: family ? "team" : "other", id: "b", owner: "agent",
      stage: closed ? "closed" : "planned", repo: remote ? "two" : "one", goal: "different",
      files: shared ? [word] : ["no"] }]
    const warning = await run("work-overlap", { current, work })
    assert.equal(warning.includes("Overlapping edits"), !family && !remote && !closed && shared)
    if (warning.includes("Notice keys: ")) {
      const seen = JSON.parse(warning.split("Notice keys: ")[1])
      assert.match(await run("work-overlap", { current, work, seen }), /No new matches/)
    }
    const age = random() % 182
    const project = { repo: "one", id: word, fork: bit(), supported: false }
    assert.match(await run("active-projects", { days: 90, projects: [project] }), /uncertain/)
    const classified = await run("active-projects", { days: 90, projects: [{ ...project, humanDays: age }] })
    assert.equal(classified.includes("dormant"), age > 90)
    const equivalent = bit(), setupTokens = random() % 30, after = 90 + random() % 15
    const data = { source: "type T" + i + " = Effect.Effect<A, E, R>", model: "m", tokenizer: "t", setupTokens,
      pairs: [{ id: "1", split: "train", before: 100, after: 80, equivalent: true },
        { id: "2", split: "holdout", before: 100, after, equivalent }] }
    const outcome = await run("vibelang-dialect", data)
    assert.equal(outcome.startsWith("Review candidate"), equivalent && after < 100 && 120 - after > setupTokens)
    const [change] = JSON.parse(outcome.split("Rollback: ")[1])
    assert.equal(change.before, data.source)
    assert.match(await run("vibelang-dialect", { ...data, source: change.after }), /Rollback: \[\]/)
  }
  await assert.rejects(run("vibelang-dialect", { source: "// an unrelated program", pairs: [], setupTokens: 0, model: "m", tokenizer: "t" }))
  await assert.rejects(run("active-projects", { days: 90, projects: [{ id: "a", repo: "x" }, { id: "a", repo: "y" }] }))
})


test("read-only GitHub inputs keep exact revisions, retries, incomplete scans and human activity separate", async () => {
  const { collectGitHub } = await import("./engineering-inputs.mjs")
  const revision = "a".repeat(40)
  const spec = { repo: "org/cli", revision, workflow: "ci.yml", checks: [{ name: "ci", state: "passed" }] }
  const run = { head_sha: revision, event: "push", status: "completed", conclusion: "success", run_attempt: 2 }
  const out = await collectGitHub("launch-readiness", spec, async () => ({
    total_count: 2, workflow_runs: [run, { ...run, run_attempt: 1, head_sha: "old" }]
  }))
  assert.deepEqual(out.checks.map(c => c.state), ["pending"])
  await assert.rejects(collectGitHub("launch-readiness", { ...spec, repo: "not/a/repo" }), /owner/)
  const projects = await collectGitHub("active-projects", { repositories: [{ repo: spec.repo }] },
    async path => path.includes("/commits") ? [{ author: { type: "Bot" } }] :
      { id: 77, full_name: spec.repo, size: 1, owner: { login: "org" } })
  assert.equal(projects.projects[0].humanDays, undefined)
  const related = await collectGitHub("work-overlap", { current: { repo: spec.repo, files: ["a"] }, work: [{ id: "planned" }] },
    async path => path.includes("/files") ? [{ filename: "b", previous_filename: "a" }] :
      Array.from({ length: 11 }, (_, i) => ({ number: i + 1, title: "Rename", user: { login: "Ada" } })))
  assert.equal(related.work.length, 11)
  assert.equal(related.incomplete, true)
  assert.deepEqual(related.work[1].files, ["a"])
})

test("marketing timelines agree across Play and standalone exports, with bounded captions and contiguous cuts", async () => {
  const { definitions } = await import("./site/live-request.mjs")
  const { exportTypeScript } = await import("./site/codegen.mjs")
  const { patternFlow } = await import("./site/patterns.mjs")
  const bytes = (await compileRuntime(false)).outputFiles[0].contents
  const { runCatalog } = await import("data:text/javascript;base64," + Buffer.from(bytes).toString("base64"))
  const films = definitions.filter(d => d.film)
  assert.equal(films.length, 3)
  let seed = 4171
  for (const film of films) {
    const run = await compileProgram(exportTypeScript(patternFlow(film)))
    const plan = JSON.parse((await run(film.sample)).result)
    assert.deepEqual(JSON.parse((await runCatalog(film.id, film.sample)).result), plan)
    assert.equal(plan.duration, {"social-video":10,"feature-walkthrough-video":25,"product-launch-video":16}[film.id])
    assert.equal(plan.width < plan.height, film.id === "social-video")
    await assert.rejects(run(film.sample, AbortSignal.abort()))
    for (let i = 0; i < 64; i++) {
      seed = (Math.imul(seed,1664525)+1013904223) >>> 0
      const brief = JSON.parse(film.sample)
      const n = seed % brief.captions.length
      const caption = ["", "a".repeat(seed%68+1), "\nline", "♫ <i> & -->", "   ", "mix it"][seed%6]
      brief.captions[n] = caption
      if (i%7 === 0) brief.captions.pop()
      const s = plan.shots[n]
      const result = runCatalog(film.id, JSON.stringify(brief))
      if (!caption.trim() || caption.includes("\n") || caption.length > Math.min(52,17*(s.end-s.start)) || i%7 === 0) {
        await assert.rejects(result)
        continue
      }
      const cut = JSON.parse((await result).result)
      assert.equal(cut.shots[n].text, caption)
      assert.equal(cut.vtt.includes("<i>"), false)
      assert.equal(cut.shots[0].start, 0)
      assert.equal(cut.shots.at(-1).end, cut.duration)
      for (const [j,row] of cut.shots.entries()) {
        assert.ok(row.end > row.start)
        if (j) assert.equal(row.start, cut.shots[j-1].end)
      }
    }
  }
})

test("exported Fan out joins both results before Eval scores the combined output", async () => {
  const { exportTypeScript } = await import("./site/codegen.mjs")
  const { block } = await import("./site/blocks.mjs")
  const flow = { name: "Quality", trigger: block("manual"), steps: [
    block("fanout", "Collect", { lists: [[block("agent", "Trim")], [block("agent", "Upper")]] }),
    block("eval", "Grade", { threshold: "90", text: "Require two nonempty strings." })
  ] }
  const run = await compileProgram(exportTypeScript(flow) + `
    import { Interpreter } from "@smthrs/flow"
    import { FlowEngine } from "@smthrs/engine"
    import * as Effect from "effect/Effect"
    import * as Layer from "effect/Layer"
    import * as Digest from "effect/crypto/Digest"
    import * as SecureRandom from "effect/crypto/SecureRandom"
    export async function run(input) {
      const actions = Layer.mergeAll(
        Trim.toLayer(({ state }) => Effect.succeed(state.value.trim())),
        Upper.toLayer(({ state }) => Effect.succeed(state.value.toUpperCase())),
        CollectJoin.toLayer(({ results }) => Effect.succeed(JSON.stringify([results.a, results.b]))),
        Grade.toLayer(({ state }) => Effect.succeed({
          score: JSON.parse(state.value).every(Boolean) ? 90 : 0, evidence: state.value
        }))
      )
      const runtime = Interpreter.layerWithImplementations(Quality, actions).pipe(
        Layer.provideMerge(FlowEngine.layerMemory),
        Layer.provideMerge(Layer.merge(Digest.layerWebCrypto, SecureRandom.layerWebCrypto))
      )
      return Effect.runPromise(Quality.execute({ input }, { executionId: crypto.randomUUID() }).pipe(Effect.provide(runtime)))
    }
  `)
  assert.equal(await run(" sample "), 'PASS · 90/100\n["sample"," SAMPLE "]')
  assert.equal(await run(" "), 'FAIL · 0/100\n[""," "]')
})
