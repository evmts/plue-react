import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"
import { integrity, registryPublisher, registryTarballUrl } from "./publish-release.mjs"

// Exercise the production registry boundary without publishing or waiting.
const fixture = (responses) => {
  const calls = []
  const adapter = registryPublisher({
    run: (command, args) => {
      assert.equal(command, "pnpm")
      calls.push(args)
      const response = responses[args[0]].shift()
      assert.notEqual(response, undefined, `Unexpected registry call: ${args.join(" ")}`)
      if (response instanceof Error) throw response
      if (typeof response === "string" && response.startsWith("sha512-")) return JSON.stringify(response)
      if (response !== 200) throw Object.assign(new Error(`E${response}`), { stdout: `E${response}` })
      return '"sha512-verified"'
    },
    pause: (seconds) => calls.push(["sleep", String(seconds)]),
    random: () => 0
  })
  return { adapter, calls }
}

test("new names publish with provenance from a detached tag checkout", () => {
  const workflow = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8")
  assert.doesNotMatch(workflow, /secrets\.NPM_TOKEN/)
  const { adapter, calls } = fixture({ view: [404], publish: [200] })
  assert.equal(adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), undefined)
  adapter.publish("kernel.tgz", { version: "1.0.0-rc.0" })
  assert.deepEqual(calls[1], ["publish", "kernel.tgz", "--provenance", "--access", "public", "--tag", "staging", "--no-git-checks"])
})

// pnpm 11 answers a missing version of an existing name without a 404; the
// v1.0.0-rc.1 tag run 37963844319 stopped on it before publishing anything.
test("a missing version of an existing name and a new name both read as absent", () => {
  const pnpmViewFailure = (code, message) => Object.assign(new Error("Command failed: pnpm view"), {
    status: 1,
    stdout: `{\n  "error": {\n    "code": "${code}",\n    "message": "${message}"\n  }\n}\n`,
    stderr: ""
  })
  const adapter = registryPublisher({
    run: (command, [, spec]) => {
      if (spec === "@smthrs/errors@1.0.0-rc.1") throw pnpmViewFailure("ERR_PNPM_PACKAGE_NOT_FOUND", "No matching version found for @smthrs/errors@1.0.0-rc.1")
      throw pnpmViewFailure("ERR_PNPM_FETCH_404", "GET https://registry.npmjs.org/@smthrs%2Fcanonical: Not Found - 404")
    },
    pause: () => assert.fail("an absent version is not transient")
  })
  assert.equal(adapter.readRegistry("@smthrs/errors@1.0.0-rc.1"), undefined)
  assert.equal(adapter.readRegistry("@smthrs/canonical@1.0.0-rc.1"), undefined)
})

test("already published versions return their exact integrity for candidate verification", () => {
  const { adapter, calls } = fixture({ view: [200], publish: [] })
  assert.equal(adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), "sha512-verified")
  assert.deepEqual(calls.map(([command]) => command), ["view"])
})

test("transient prechecks back off before deciding whether to publish", () => {
  const { adapter, calls } = fixture({ view: [429, 503, 500, 404], publish: [] })
  assert.equal(adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), undefined)
  assert.deepEqual(calls.filter(([command]) => command === "sleep"), [["sleep", "10"], ["sleep", "30"], ["sleep", "60"]])
})

test("an exhausted or unauthorized precheck fails closed", () => {
  for (const failures of [[429, 503, 500, 503], [401]]) {
    const { adapter, calls } = fixture({ view: failures, publish: [] })
    assert.throws(() => adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"))
    assert.equal(calls.some(([command]) => command === "publish"), false)
  }
})

test("publication retries use all three delays and stop after exhaustion", () => {
  for (const last of [200, 503]) {
    const { adapter, calls } = fixture({ view: Array(7).fill(404), publish: [503, 503, 503, last] })
    const publish = () => adapter.publish("kernel.tgz", { name: "@smthrs/kernel", version: "1.0.0-rc.0", integrity: "sha512-verified" })
    if (last === 200) publish()
    else assert.throws(publish)
    assert.equal(calls.filter(([command]) => command === "publish").length, 4)
    assert.deepEqual(calls.filter(([command]) => command === "sleep"), [["sleep", "10"], ["sleep", "30"], ["sleep", "60"]])
  }
})

test("registry socket, timeout and temporary DNS failures use bounded retries", () => {
  for (const code of ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ESOCKETTIMEDOUT", "EAI_AGAIN", "EPIPE", "ENETUNREACH", "EHOSTUNREACH"]) {
    const error = Object.assign(new Error("registry transport failed"), { code })
    const { adapter, calls } = fixture({ view: [error, error, error, 200], publish: [] })
    assert.equal(adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), "sha512-verified")
    assert.deepEqual(calls.filter(([command]) => command === "sleep"), [["sleep", "10"], ["sleep", "30"], ["sleep", "60"]])
  }
  const error = new Error("socket hang up")
  const { adapter, calls } = fixture({ view: [error, error, error, error], publish: [] })
  assert.throws(() => adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), /socket hang up/)
  assert.equal(calls.filter(([command]) => command === "view").length, 4)
})

test("a lost publication acknowledgement checks exact registry bytes without re-uploading", () => {
  const entry = { name: "@smthrs/kernel", version: "1.0.0-rc.0", integrity: "sha512-verified" }
  const error = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
  for (const present of [false, true]) {
    const { adapter, calls } = fixture({ view: [present ? 200 : 404], publish: [error] })
    adapter.publish("kernel.tgz", entry)
    assert.deepEqual(calls.map(([command]) => command), ["publish", "view"])
    assert.deepEqual(calls[1], ["view", "@smthrs/kernel@1.0.0-rc.0", "dist.integrity", "--json"])
  }
  const { adapter, calls } = fixture({ view: ["sha512-other"], publish: [error] })
  assert.throws(() => adapter.publish("kernel.tgz", entry), /Registry integrity mismatch/)
  assert.deepEqual(calls.map(([command]) => command), ["publish", "view"])
})

test("credentials, TLS trust failures and other permanent errors never retry", () => {
  for (const error of [new Error("E401"), new Error("E403"), Object.assign(new Error("certificate rejected"), { code: "CERT_HAS_EXPIRED" }), new Error("unknown registry failure")]) {
    const { adapter, calls } = fixture({ view: [error], publish: [error] })
    assert.throws(() => adapter.readRegistry("@smthrs/kernel@1.0.0-rc.0"), (cause) => cause === error)
    assert.throws(() => adapter.publish("kernel.tgz", { name: "@smthrs/kernel", version: "1.0.0-rc.0", integrity: "sha512-verified" }), (cause) => cause === error)
    assert.deepEqual(calls.map(([command]) => command), ["view", "publish"])
  }
})


test("promotion uses npm with the token-capable dist-tag command and retries transient writes", () => {
  const calls = [], pauses = []
  const entry = { name: "smthrs", version: "1.0.0-rc.0" }
  const adapter = registryPublisher({ pause: (seconds) => pauses.push(seconds), random: () => 0, run: (command, args) => {
    assert.equal(command, "npm")
    calls.push(args)
    if (calls.length === 1) throw new Error("E503")
    return ""
  } })
  adapter.promote(entry)
  adapter.promote({ ...entry, version: "1.0.0" })
  assert.deepEqual(calls, [
    ["dist-tag", "add", "smthrs@1.0.0-rc.0", "next"],
    ["dist-tag", "add", "smthrs@1.0.0-rc.0", "next"],
    ["dist-tag", "add", "smthrs@1.0.0", "latest"]
  ])
  assert.deepEqual(pauses, [10])
})

test("version verification requires npm to serve the exact requested version", () => {
  for (const response of [undefined, "1.0.0-rc.0", "1.0.0-rc.1", null]) {
    const adapter = registryPublisher({ run: (command, args) => {
      assert.equal(command, "npm")
      assert.deepEqual(args, ["view", "smthrs@1.0.0-rc.0", "version", "--json"])
      if (response === undefined) throw new Error("E404")
      return JSON.stringify(response)
    } })
    assert.equal(adapter.verifyVersion({ name: "smthrs", version: "1.0.0-rc.0" }), response === "1.0.0-rc.0")
  }
})

test("consumer tag reads use npm and distinguish absent tags from failed reads", () => {
  const entry = { name: "@smthrs/kernel" }
  for (const output of ["", undefined, JSON.stringify("2.0.0")]) {
    const adapter = registryPublisher({ run: (command, args) => {
      assert.equal(command, "npm")
      assert.deepEqual(args, ["view", entry.name, "dist-tags.latest", "--json"])
      if (output === undefined) throw new Error("E404")
      return output
    } })
    assert.equal(adapter.readTag(entry, "latest"), output ? "2.0.0" : undefined)
  }
  for (const error of [new Error("E403"), new Error("invalid registry response")]) {
    const adapter = registryPublisher({ run: () => { throw error } })
    assert.throws(() => adapter.readTag(entry, "next"), (cause) => cause === error)
  }
})

const oidcEnv = {
  RELEASE_TRUSTED_NPM: "/runner/trusted-npm/node_modules/npm/bin/npm-cli.js",
  GITHUB_ACTIONS: "true",
  GITHUB_REPOSITORY: "smithersai/smithers",
  ACTIONS_ID_TOKEN_REQUEST_URL: "https://example.invalid/oidc",
  ACTIONS_ID_TOKEN_REQUEST_TOKEN: "synthetic-request",
  NPM_CONFIG_USERCONFIG: "/runner/setup-node.npmrc",
  npm_config_userconfig: "/runner/other.npmrc",
  NODE_AUTH_TOKEN: "synthetic-node-auth",
  NPM_TOKEN: "synthetic-registry",
  GITHUB_TOKEN: "synthetic-gh"
}

test("scoped and unscoped packages publish and move tags through trusted npm without repository credentials", () => {
  const calls = []
  const adapter = registryPublisher({ env: oidcEnv, run: (command, args, options) => {
    calls.push([command, args, options.env])
    return ""
  } })
  const entry = { name: "smithers-ci", version: "1.0.0-rc.24" }
  adapter.publish("ci.tgz", entry)
  adapter.promote(entry, "next")
  adapter.promote(entry, "latest")
  const { RELEASE_TRUSTED_NPM: cli, GITHUB_ACTIONS, GITHUB_REPOSITORY, ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN } = oidcEnv
  const clean = { GITHUB_ACTIONS, GITHUB_REPOSITORY, ACTIONS_ID_TOKEN_REQUEST_URL, ACTIONS_ID_TOKEN_REQUEST_TOKEN, NPM_CONFIG_USERCONFIG: "/dev/null" }
  assert.deepEqual(calls, [
    [process.execPath, [cli, "publish", "ci.tgz", "--provenance", "--access", "public", "--tag", "staging"], clean],
    [process.execPath, [cli, "dist-tag", "add", "smithers-ci@1.0.0-rc.24", "next"], clean],
    [process.execPath, [cli, "dist-tag", "add", "smithers-ci@1.0.0-rc.24", "latest"], clean]
  ])
  for (const name of ["smthrs", "@smthrs/cli"]) {
    adapter.publish("other.tgz", { ...entry, name })
    adapter.promote({ ...entry, name })
    assert.deepEqual(calls.slice(-2), [
      [process.execPath, [cli, "publish", "other.tgz", "--provenance", "--access", "public", "--tag", "staging"], clean],
      [process.execPath, [cli, "dist-tag", "add", `${name}@${entry.version}`, "next"], clean]
    ])
  }
})

test("missing OIDC or a forbidden tag stops trusted publication without falling back to the token", () => {
  for (const key of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN"]) {
    assert.throws(() => registryPublisher({ env: { ...oidcEnv, [key]: "" } }), /id-token: write/)
  }
  const commands = []
  const adapter = registryPublisher({ env: oidcEnv, run: (command) => {
    commands.push(command)
    throw new Error("E403")
  } })
  assert.throws(() => adapter.promote({ name: "smithers-ci", version: "1.0.0" }), /E403/)
  assert.deepEqual(commands, [process.execPath])
})

test("verifyTarballIntegrity uses injectable fetchTarball with name and version", () => {
  const fetched = []
  const adapter = registryPublisher({
    pause: () => {}, env: {}, random: () => 0,
    run: () => JSON.stringify("sha512-test"),
    fetchTarball: (name, version) => {
      fetched.push({ name, version })
      return Buffer.from("correct-bytes")
    }
  })
  const entry = { name: "@smthrs/kernel", version: "1.0.0-rc.0", filename: "smthrs-kernel-1.0.0-rc.0.tgz", integrity: integrity(Buffer.from("correct-bytes")) }
  const result = adapter.verifyTarballIntegrity(entry)
  assert.equal(result, entry.integrity)
  assert.deepEqual(fetched, [{ name: "@smthrs/kernel", version: "1.0.0-rc.0" }])
  assert.throws(() => adapter.verifyTarballIntegrity({ ...entry, integrity: "sha512-wrong" }), /Registry tarball integrity mismatch/)
})

test("verifyTarballIntegrity propagates fetchTarball transport failures", () => {
  const adapter = registryPublisher({
    pause: () => {}, env: {}, random: () => 0,
    run: () => JSON.stringify("sha512-test"),
    fetchTarball: () => { throw new Error("ECONNRESET: curl failed") }
  })
  assert.throws(() => adapter.verifyTarballIntegrity({ name: "pkg", version: "1.0.0", filename: "pkg-1.0.0.tgz", integrity: "sha512-test" }), /ECONNRESET/)
})

test("registryTarballUrl derives canonical scoped and unscoped URLs with strict validation", () => {
  assert.equal(registryTarballUrl("pkg", "1.0.0"), "https://registry.npmjs.org/pkg/-/pkg-1.0.0.tgz")
  assert.equal(registryTarballUrl("@smthrs/flow", "1.0.0"), "https://registry.npmjs.org/@smthrs/flow/-/flow-1.0.0.tgz")
  assert.equal(registryTarballUrl("@smthrs/kernel", "1.0.0-rc.0"), "https://registry.npmjs.org/@smthrs/kernel/-/kernel-1.0.0-rc.0.tgz")
  assert.equal(registryTarballUrl("smithers-ci", "2.0.0"), "https://registry.npmjs.org/smithers-ci/-/smithers-ci-2.0.0.tgz")
  assert.throws(() => registryTarballUrl("INVALID", "1.0.0"), /Invalid package name/)
  assert.throws(() => registryTarballUrl("pkg", "not-a-version"), /Invalid version/)
  assert.throws(() => registryTarballUrl("../escape", "1.0.0"), /Invalid package name/)
})

test("scoped package tarball verification uses canonical URL not pnpm pack filename", () => {
  const fetched = []
  const adapter = registryPublisher({
    pause: () => {}, env: {}, random: () => 0,
    run: () => JSON.stringify("sha512-test"),
    fetchTarball: (name, version) => {
      fetched.push({ name, version })
      return Buffer.from("scoped-bytes")
    }
  })
  const entry = { name: "@smthrs/flow", version: "1.0.0", filename: "smthrs-flow-1.0.0.tgz", integrity: integrity(Buffer.from("scoped-bytes")) }
  adapter.verifyTarballIntegrity(entry)
  assert.deepEqual(fetched, [{ name: "@smthrs/flow", version: "1.0.0" }])
})

test("trusted-only plans reject new package names and missing CLI paths before writes", () => {
  const env = { RELEASE_TRUSTED_ONLY: "true" }
  const registry = registryPublisher({ env, run: (_, args) => {
    assert.equal(args[0], "view")
    throw new Error("E404")
  } })
  const entry = { name: "@smthrs/cli", version: "1.0.0" }
  assert.throws(() => registry.readName(entry.name), /existing npm package/)
  assert.throws(() => registry.publish("cli.tgz", entry), /RELEASE_TRUSTED_NPM/)
  assert.throws(() => registry.promote(entry), /RELEASE_TRUSTED_NPM/)
  const workflow = readFileSync(new URL("../../../.github/workflows/npm-dist-tag.yml", import.meta.url), "utf8")
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN/)
  assert.match(workflow, /id-token: write/)
})
