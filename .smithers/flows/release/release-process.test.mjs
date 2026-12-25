import assert from "node:assert/strict"
import { test } from "node:test"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { alive, descendantsOf, exited, processStates, processTable, selfReportedPid } from "./fixtures/installed-consumer/process-state.mjs"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { captureProcess, consumerEnv, mapReleasePackages, probePackageImports, redactCredentials, superviseProcess } from "./release-process.mjs"

/**
 * A deadline a spawned Node must outlast to start, read its input and write.
 * A loaded host takes over 300 ms to start Node, and a deadline that fires
 * first leaves no output, pid file or exit to check.
 */
const startupMs = 5000

const node = (source, options) => captureProcess(process.execPath, ["--eval", source], process.cwd(), options)

test("package results stay in manifest order when a later package finishes first", async () => {
  const { promise, resolve } = Promise.withResolvers()
  const started = []
  const complete = []
  const results = mapReleasePackages(["first", "second", "third"], async (name) => {
    started.push(name)
    if (name === "first") await promise
    complete.push(name)
    return name.toUpperCase()
  }, 2)
  assert.deepEqual(started, ["first", "second"])
  await new Promise((done) => setImmediate(done))
  assert.deepEqual(complete, ["second", "third"])
  resolve()
  assert.deepEqual(await results, ["FIRST", "SECOND", "THIRD"])
  assert.deepEqual(await mapReleasePackages([], () => assert.fail()), [])
})

test("a broken ESM entry still gets a fresh CommonJS process and cannot hide a later package failure", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "smthrs-imports-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const entries = [{ name: "bad-import" }, { name: "bad-require" }, { name: "both" }]
  for (const { name } of entries) {
    const directory = join(root, "node_modules", name)
    mkdirSync(directory, { recursive: true })
    writeFileSync(join(directory, "package.json"), JSON.stringify({
      name, exports: { import: "./entry.mjs", require: "./entry.cjs" }
    }))
    for (const [file, mode] of [["entry.mjs", "import"], ["entry.cjs", "require"]]) {
      writeFileSync(join(directory, file), name === "bad-" + mode
        ? 'throw new Error("failed ' + mode + '")'
        : 'console.log(process.pid)')
    }
  }
  const results = await probePackageImports(entries, root, captureProcess, 2)
  assert.deepEqual(results.map(({ entry, esm, cjs }) => [entry.name, esm.ok, cjs.ok]), [
    ["bad-import", false, true], ["bad-require", true, false], ["both", true, true]
  ])
  assert.match(results[0].esm.output, /failed import/)
  assert.match(results[1].cjs.output, /failed require/)
  assert.notEqual(results[2].esm.output, results[2].cjs.output)
})

test("drains all output before classifying a successful release probe", async () => {
  const result = await node('process.stdout.write("x".repeat(200_000)); process.stderr.write("end")')
  assert.deepEqual(result, { ok: true, output: "x".repeat(200_000) + "end" })
})

test("a nonzero probe retains its diagnostics and failing outcome", async () => {
  const result = await node('process.stdout.write("partial"); process.stderr.write("failure"); process.exitCode = 9')
  assert.equal(result.ok, false)
  assert.ok(result.output.startsWith("partialfailure"))
})

test("noninteractive probes receive EOF instead of waiting for input", async () => {
  const result = await node('process.stdin.on("end", () => process.stdout.write("eof")); process.stdin.resume()', {
    timeoutMs: 5000
  })
  assert.deepEqual(result, { ok: true, output: "eof" })
})

test("an executable that cannot start produces a useful failed result", async () => {
  const result = await captureProcess("/nonexistent/smthrs-release-probe", [], process.cwd())
  assert.equal(result.ok, false)
  assert.match(result.output, /ENOENT/)
})

test("a probe that never terminates is killed within its budget", async () => {
  const result = await node("setInterval(() => {}, 1000)", { timeoutMs: 100 })
  assert.equal(result.ok, false)
  assert.match(result.output, /timed out after 100 ms/)
})

test("a supervised process reads its input and keeps stdin open until the probe settles", async () => {
  let output = ""
  const { failure, code, signal } = await superviseProcess(process.execPath, [
    "--eval",
    'process.stdin.on("data", (chunk) => process.stdout.write("read " + chunk)); process.stdin.on("end", () => process.stdout.write("eof"))'
  ], {
    cwd: process.cwd(),
    input: "request\n",
    timeoutMs: startupMs,
    onOutput: (chunk) => { output += chunk }
  })
  assert.deepEqual({ failure: failure.message, code, signal }, { failure: `Command timed out after ${startupMs} ms before its output closed`, code: null, signal: null })
  assert.equal(output, "read request\n")
})

/** Parent writes, starts one owned descendant with the given stdio, records its PID, and exits 0. */
const parentWithDescendant = (pidFile, stdio) => `
  const { spawn } = require("node:child_process")
  const { writeFileSync } = require("node:fs")
  const child = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: ${JSON.stringify(stdio)} })
  writeFileSync(${JSON.stringify(pidFile)}, String(child.pid))
  process.stdout.write("parent finished\\n")
  process.exit(0)
`

const withDescendant = async (t, stdio, run) => {
  const root = mkdtempSync(join(tmpdir(), "release-probe-"))
  const pidFile = join(root, "pid")
  let pid
  t.after(() => {
    if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL")
    rmSync(root, { recursive: true, force: true })
  })
  const result = await run(parentWithDescendant(pidFile, stdio))
  pid = Number(readFileSync(pidFile, "utf8"))
  return { result, pid }
}

test("an expired output drain fails the probe even after its parent exited 0, and kills the descendant", async (t) => {
  const started = Date.now()
  const { result, pid } = await withDescendant(t, ["ignore", "inherit", "inherit"], (source) => node(source, { timeoutMs: startupMs }))
  const elapsed = Date.now() - started
  assert.equal(result.ok, false)
  assert.ok(result.output.startsWith("parent finished\n"))
  assert.match(result.output, new RegExp(`timed out after ${startupMs} ms before its output closed`))
  assert.ok(elapsed >= startupMs && elapsed < startupMs + 1700, `settled after ${elapsed} ms`)
  assert.equal(await exited(pid), true)
})

test("a successful probe still reaps an owned descendant that closed its output", async (t) => {
  const { result, pid } = await withDescendant(t, "ignore", (source) => node(source, { timeoutMs: 5000 }))
  assert.deepEqual(result, { ok: true, output: "parent finished\n" })
  assert.equal(await exited(pid), true)
})

test("excessive probe output fails rather than growing the gate without bound", async () => {
  const result = await node('process.stdout.write("x".repeat(200_000))', { maxOutputBytes: 4096 })
  assert.equal(result.ok, false)
  assert.match(result.output, /exceeds its 4096-byte limit/)
  assert.ok(result.output.length < 8192)
})

test("a targeted process snapshot agrees with a real child's recorded parent and inherited group", async (t) => {
  const child = spawn(process.execPath, ["--eval", `
    process.on("message", () => {})
    process.send({ pid: process.pid, parent: process.ppid })
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  })
  const [recorded] = await once(child, "message")
  const snapshot = processStates([process.pid, recorded.pid])
  assert.deepEqual([...snapshot.keys()].sort((a, b) => a - b), [process.pid, recorded.pid].sort((a, b) => a - b))
  assert.equal(snapshot.get(process.pid).parent, process.ppid)
  assert.equal(snapshot.get(recorded.pid).parent, recorded.parent)
  assert.equal(recorded.parent, process.pid)
  assert.equal(snapshot.get(recorded.pid).group, snapshot.get(process.pid).group)
  assert.equal(snapshot.get(recorded.pid).stopped, false)
  assert.throws(() => processStates([1]), /Invalid fixture PID/)
})

test("the process table finds a real grandchild below this process and nothing above it", async (t) => {
  // The installed containment fixture finds its shell child this way. On
  // Linux that child is confined in a PID namespace (#3140) and announces
  // pid 2; dry run 37862357655 took that for the host's pid 2 and signalled it.
  const child = spawn(process.execPath, ["--eval", `
    const { spawn } = require("node:child_process")
    const grandchild = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], { stdio: "ignore" })
    process.send({ pid: process.pid, grandchild: grandchild.pid })
    process.on("message", () => {})
  `], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
  const [recorded] = await once(child, "message")
  t.after(async () => {
    try { process.kill(recorded.grandchild, "SIGKILL") } catch (error) { if (error.code !== "ESRCH") throw error }
    if (child.exitCode !== null || child.signalCode !== null) return
    const exited = once(child, "exit")
    child.kill("SIGKILL")
    await exited
  })
  const table = processTable()
  assert.deepEqual(table.get(recorded.pid), processStates([recorded.pid]).get(recorded.pid))
  assert.equal(table.get(recorded.grandchild)?.parent, recorded.pid)
  const below = descendantsOf(table, process.pid)
  assert.ok(below.indexOf(recorded.pid) >= 0 && below.indexOf(recorded.pid) < below.indexOf(recorded.grandchild),
    "a child is listed before its own child")
  assert.deepEqual(descendantsOf(table, recorded.pid), [recorded.grandchild])
  assert.deepEqual(descendantsOf(table, recorded.grandchild), [])
  assert.equal(descendantsOf(table, recorded.pid).includes(process.pid), false)
})

test("a process's own view of its pid is the innermost NSpid entry on Linux and its pid elsewhere", () => {
  const status = (line) => (path) => {
    assert.equal(path, "/proc/4242/status")
    return `Name:\tnode\n${line}Pid:\t4242\n`
  }
  // bubblewrap's first sandboxed command, seen from the host.
  assert.equal(selfReportedPid(4242, "linux", status("NSpid:\t4242\t2\n")), 2)
  assert.equal(selfReportedPid(4242, "linux", status("NSpid:\t4242\t17\t2\n")), 2)
  // Not in a nested namespace, and a kernel that reports no NSpid line.
  assert.equal(selfReportedPid(4242, "linux", status("NSpid:\t4242\n")), 4242)
  assert.equal(selfReportedPid(4242, "linux", status("")), 4242)
  // The process exited between the table and the read.
  assert.equal(selfReportedPid(4242, "linux", () => { throw new Error("ENOENT") }), undefined)
  assert.equal(selfReportedPid(4242, "darwin", () => { throw new Error("never read off Linux") }), 4242)
  assert.equal(selfReportedPid(process.pid), process.pid)
})

// Synthetic sentinels only: no real credential is read or printed (#5185).
const sentinels = {
  NPM_TOKEN: "synthetic-npm-token-5185",
  GH_TOKEN: "synthetic-gh-token-5185",
  NODE_AUTH_TOKEN: "synthetic-node-auth-5185",
  SMITHERS_CACHE_READ_TOKEN: "synthetic-cache-read-5185",
  SMITHERS_CACHE_WRITE_TOKEN: "synthetic-cache-write-5185",
  AWS_SECRET_ACCESS_KEY: "synthetic-aws-secret-5185"
}

test("a release consumer keeps its toolchain, proxy and native helper and loses every credential", () => {
  const env = {
    ...sentinels,
    Path: "/bin",
    HOME: "/home/release",
    LC_ALL: "C",
    https_proxy: "http://proxy.invalid:3128",
    npm_config_registry: "http://127.0.0.1:4873/",
    "npm_config_//registry.npmjs.org/:_authToken": "synthetic-npmrc-token-5185",
    NPM_CONFIG_USERCONFIG: "/runner/temp/.npmrc",
    pnpm_config_registry: "http://127.0.0.1:4873/",
    SMITHERS_NATIVE_HELPERS_DIR: "/helpers",
    SMITHERS_WORKSPACE_JJ_EXPORT_BINARY: "/helpers/smithers-jj-export",
    SMITHERS_CACHE_URL: "https://cache.invalid",
    GITHUB_REPOSITORY: "smithersai/smithers",
    UNSET: undefined
  }
  const expected = {
    Path: "/bin",
    HOME: "/home/release",
    LC_ALL: "C",
    https_proxy: "http://proxy.invalid:3128",
    npm_config_registry: "http://127.0.0.1:4873/",
    pnpm_config_registry: "http://127.0.0.1:4873/",
    SMITHERS_NATIVE_HELPERS_DIR: "/helpers",
    SMITHERS_WORKSPACE_JJ_EXPORT_BINARY: "/helpers/smithers-jj-export"
  }
  assert.deepEqual(consumerEnv(env), expected)
  assert.deepEqual(consumerEnv(consumerEnv(env)), expected)
})

test("printed consumer diagnostics name a credential instead of showing it", () => {
  const text = `token=${sentinels.NPM_TOKEN} cache=${sentinels.SMITHERS_CACHE_READ_TOKEN} via http://user:hunter22@proxy.invalid:3128/ CI=true`
  assert.equal(
    redactCredentials(text, { ...sentinels, CI: "true" }),
    "token=[redacted NPM_TOKEN] cache=[redacted SMITHERS_CACHE_READ_TOKEN] via http://user:[redacted]@proxy.invalid:3128/ CI=true"
  )
})

test("a probe's captured output never carries a credential the caller holds", async () => {
  const saved = Object.fromEntries(Object.keys(sentinels).map((name) => [name, process.env[name]]))
  Object.assign(process.env, sentinels)
  try {
    // The child rebuilds the value instead of reading it, as a consumer that
    // found it in a file would; neither the argument nor the output holds it.
    const result = await node('process.stdout.write(["synthetic", "npm", "token", "5185"].join("-")); process.exitCode = 1')
    assert.equal(result.ok, false)
    assert.ok(result.output.startsWith("[redacted NPM_TOKEN]"), result.output)
    assert.ok(!result.output.includes(sentinels.NPM_TOKEN))
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
  }
})


for (const mode of ['abort', 'callback']) test('supervisor ' + mode + ' failure awaits child closure before resolving', async () => {
  const controller = new AbortController(), failure = new Error('capture failed')
  let pid
  const result = await superviseProcess(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000)'], {
    timeoutMs: 5000,
    signal: controller.signal,
    onOutput: chunk => {
      pid = Number(chunk.toString().trim())
      if (mode === 'abort') controller.abort(failure)
      else throw failure
    }
  })
  assert.equal(result.failure, failure)
  assert.ok(pid > 1)
  assert.equal(alive(pid), false, 'the child has been reaped at settlement')
})

test('a pre-aborted supervisor never starts its process', async () => {
  const failure = new Error('capture unavailable')
  const result = await superviseProcess('/does-not-exist-smithers', [], { signal: AbortSignal.abort(failure) })
  assert.deepEqual(result, { failure, code: null, signal: null })
})


test('a synchronous spawn refusal becomes a failed supervisor result', async () => {
  const result = await superviseProcess(process.execPath, [], { cwd: 42 })
  assert.equal(result.failure.code, 'ERR_INVALID_ARG_TYPE')
  assert.equal(result.code, null)
})

test('a startup observer failure also terminates and awaits its child', async () => {
  const failure = new Error('cannot record startup')
  const result = await superviseProcess(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    onSpawn: () => { throw failure },
    timeoutMs: 5000
  })
  assert.equal(result.failure, failure)
  assert.equal(result.code, null)
})
