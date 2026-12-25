/** `node --test experiments/PORT-4198/test/*.test.mjs`. Runs against the real workerd and Node; nothing is stubbed. */
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { HostProfile, openHost } from "../src/host.mjs"
import { prove } from "../src/prove.mjs"

const fixture = (name) => fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url))
const proofOf = async (name, hostName) => {
  const host = openHost(hostName)
  const proof = await prove(fixture(name), host, new HostProfile(host))
  return { ...proof, of: (each) => proof.exports.find((one) => one.name === each) }
}

test("a missing global is explained by the path to it", async () => {
  const proof = await proofOf("calls.mjs", "workerd")
  const { breaks, call } = proof.of("inConstructor")
  assert.equal(call, "breaks")
  assert.equal(breaks[0].needs, "document")
  assert.match(breaks[0].chain[0], /^inConstructor \(.*fixtures\/calls\.mjs:\d+\)$/)
  assert.match(breaks[0].chain.at(-1), /^Holder \(.*fixtures\/calls\.mjs:\d+\)$/)
})

test("the host, not a list, decides what is missing", async () => {
  const onWorkerd = await proofOf("calls.mjs", "workerd")
  const onNode = await proofOf("calls.mjs", "node")
  assert.equal(onWorkerd.of("generated").call, "breaks")
  assert.equal(onNode.of("generated").call, "runs")
  assert.equal(onNode.of("bareBuffer").call, "runs")
  assert.equal(onNode.of("bareDocument").call, "breaks")
})

test("feature detection and lookalike names are not breaks", async () => {
  const proof = await proofOf("calls.mjs", "workerd")
  for (
    const name of [
      "typeofAnd", "earlyReturn", "inGuard", "namedGuard", "functionGuard", "caught", "caughtThroughCall", "fallbackChain",
      "parameterDocument", "localProcess", "propertyNamed", "inString", "tablePlain", "webStandard", "shadowedFunction"
    ]
  ) assert.equal(proof.of(name).call, "runs", name)
})

test("a catch that throws through a helper recovers nothing", async () => {
  const proof = await proofOf("calls.mjs", "workerd")
  assert.equal(proof.of("rethrowsThroughHelper").call, "breaks")
  assert.equal(proof.of("rethrows").call, "breaks")
})

test("a module reached only through import() is read", async () => {
  const proof = await proofOf("calls.mjs", "workerd")
  assert.equal(proof.of("lazyWasm").call, "breaks")
})

test("a global named at run time, or handed away, is unknown, never a pass", async () => {
  const proof = await proofOf("calls.mjs", "workerd")
  assert.equal(proof.of("blindParameter").call, "unknown")
  assert.equal(proof.of("blindRuntimeKey").call, "unknown")
})

test("module-scope work a Worker refuses names its source and only the exports it takes down", async () => {
  const proof = await proofOf("load.mjs", "workerd")
  assert.equal(proof.load.ok, false)
  assert.match(proof.load.error, /Disallowed operation/)
  assert.match(proof.load.at, /fixtures\/load-seeded\.mjs:1$/)
  assert.equal(proof.of("Seeded.next").load, false)
  assert.equal(proof.of("plain").load, true)
  assert.equal((await proofOf("load.mjs", "node")).load.ok, true)
})

test("the command reports and exits by the answer", () => {
  const run = (...args) =>
    spawnSync(process.execPath, [fileURLToPath(new URL("../hostproof.mjs", import.meta.url)), ...args], { encoding: "utf8" })
  const broken = run(fixture("load.mjs"), "--host", "workerd")
  assert.equal(broken.status, 1)
  assert.match(broken.stdout, /does not load {2}Seeded\.next/)
  assert.equal(run(fixture("load.mjs"), "--only", "plain").status, 0)
  assert.equal(run(fixture("load.mjs"), "--only", "absent").status, 2)
  assert.equal(run("--host", "deno").status, 2)
})
