/**
 * `smithers-ci` as a stranger gets it: the packed tarball, run by `npx` and by
 * `bunx` in a clean directory, with no workspace around it.
 *
 * The first-party packages come from the release tarballs through a loopback
 * registry, so this proves a version before it is on npm. Everything else comes
 * from the public registry, as it does for a stranger.
 *
 * usage: pnpm exec smthrs build '//packages/...:lib'
 *        node packages/ci/test/package/tarball.e2e.mjs [pack-directory]
 *
 * With no directory it packs the release set from the built packages. The
 * release workflow passes the directory it has already packed and smoke-tested.
 */
import assert from "node:assert/strict"
import { execFileSync, spawn, spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, dirname, join, resolve } from "node:path"
import { after, before, describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import { parse } from "yaml"
import { releaseRegistry } from "../../../../.smithers/flows/release/release-registry.mjs"

const repositoryRoot = fileURLToPath(new URL("../../../../", import.meta.url))

const packRelease = () => {
  const directory = mkdtempSync(join(tmpdir(), "smithers-ci-packs-"))
  execFileSync(process.execPath, [".smithers/flows/release/pack-release.mjs", directory, "--built"], {
    cwd: repositoryRoot,
    stdio: ["ignore", "ignore", "inherit"]
  })
  return directory
}

const given = process.argv[2]
const packs = given === undefined ? packRelease() : resolve(given)
const entries = JSON.parse(readFileSync(join(packs, "manifest.json"), "utf8"))
const packed = entries.find((entry) => entry.name === "smithers-ci")
const tarball = join(packs, packed.filename)

/** Installing the whole release takes minutes on a loaded machine. */
const commandLimitMs = 15 * 60 * 1000

const onPath = (name) => {
  const found = spawnSync("which", [name], { encoding: "utf8" }).stdout.trim()
  assert.notEqual(found, "", `${name} must be installed to run this test`)
  return realpathSync(found)
}

/** A directory holding only the named programs, so one runtime can be left off the path. */
const toolDirectory = (root, tools) => {
  const directory = join(root, "tools")
  mkdirSync(directory, { recursive: true })
  for (const [name, target] of Object.entries(tools)) symlinkSync(target, join(directory, name))
  return directory
}

/**
 * bubblewrap where this machine has it, so a replay is jailed as on a GitHub runner, whose /usr/bin holds it. A
 * machine that keeps it elsewhere, as ~/.local/bin, would otherwise replay unjailed and pass what a runner refuses.
 */
const jailTools = () => {
  const found = spawnSync("which", ["bwrap"], { encoding: "utf8" }).stdout.trim()
  return found === "" ? {} : { bwrap: realpathSync(found) }
}

const nodeTools = () => {
  const bin = dirname(process.execPath)
  return { node: process.execPath, npm: join(bin, "npm"), npx: join(bin, "npx"), ...jailTools() }
}

const bunTools = () => ({ bun: onPath("bun"), bunx: onPath("bun"), ...jailTools() })

/**
 * `replays` is false where no Node exists: `smthrs` runs on Node, so the replay
 * refuses and says why. `applies` also runs the workflow `apply` writes.
 */
const ways = [
  {
    name: "npx under Node",
    tools: nodeTools,
    start: ["npx", "--yes", "--package", tarball, "smithers-ci"],
    replays: true,
    applies: true
  },
  {
    name: "bunx beside Node",
    tools: () => ({ ...nodeTools(), ...bunTools() }),
    start: ["bunx", "--package", tarball, "smithers-ci"],
    replays: true
  },
  {
    name: "bunx --bun beside Node",
    tools: () => ({ ...nodeTools(), ...bunTools() }),
    start: ["bunx", "--bun", "--package", tarball, "smithers-ci"],
    replays: true
  },
  {
    name: "bunx with no Node",
    tools: bunTools,
    start: ["bunx", "--package", tarball, "smithers-ci"],
    replays: false,
    skip: ["/usr/bin/node", "/bin/node"].some(existsSync) && "this machine has a Node in its system directories"
  }
]

const run = (command, args, options) =>
  new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { ...options, stdio: ["ignore", "pipe", "pipe"], timeout: commandLimitMs, killSignal: "SIGKILL" })
    let stdout = ""
    let stderr = ""
    child.stdout.setEncoding("utf8").on("data", (chunk) => { stdout += chunk })
    child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk })
    child.once("error", reject)
    child.once("close", (status, signal) => resolveRun({ status, signal, stdout, stderr }))
  })

const git = (cwd, ...args) => {
  const result = spawnSync("git", ["-c", "user.name=Stranger", "-c", "user.email=stranger@example.test", ...args], { cwd, encoding: "utf8" })
  assert.equal(result.status, 0, result.stderr)
  return result.stdout
}

const sourcePath = ".github/workflows/ci.yml"
const appliedPath = ".github/workflows/smithers-ci.yml"
const supportedLinux = process.platform === "linux" && ["x64", "arm64"].includes(process.arch)

const commit = (repository, message, files = {}) => {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repository, path)), { recursive: true })
    writeFileSync(join(repository, path), content)
  }
  git(repository, "add", "--all")
  git(repository, "commit", "-q", "-m", message)
}

/** A real warm-up, a documentation change, a changed input and another documentation change. */
const repositoryIn = (root) => {
  const repository = join(root, "repository")
  git(root, "init", "-q", "-b", "main", repository)
  commit(repository, "warm", {
    [sourcePath]: [
      "name: CI",
      "on: [push]",
      "jobs:",
      "  check:",
      // A local replay refuses workflows whose jobs all require a different OS.
      `    runs-on: ${process.platform === "darwin" ? "macos-latest" : "ubuntu-latest"}`,
      "    steps:",
      "      - uses: actions/checkout@v4",
      "      - run: sh check.sh",
      ""
    ].join("\n"),
    "app.txt": "ok one\n",
    "check.sh": "grep -q '^ok ' app.txt\n",
    "docs/readme.md": "First\n"
  })
  commit(repository, "docs", { "docs/readme.md": "Second\n" })
  commit(repository, "input", { "app.txt": "ok two\n" })
  commit(repository, "more docs", { "docs/readme.md": "Third\n" })
  return repository
}

const checkReuse = (report, repository) => {
  const hashes = git(repository, "log", "--reverse", "--format=%H", "-4").trim().split("\n")
  assert.equal(report.firstRun?.commit, hashes[0])
  assert.deepEqual(report.commits.map(({ commit }) => commit), hashes.slice(1))
  assert.equal(report.mismatches, 0)
  for (const commit of report.commits) {
    assert.equal(commit.baseline.ok, true)
    assert.equal(commit.normal.ok, true)
    assert.deepEqual(commit.mismatches, [])
    assert.deepEqual(commit.baseline.counts, { hit: 0, ran: 1, failed: 0, skipped: 0 })
    // Without a read recorder or declared inputs, reuse would be unsound.
    if (process.platform === "darwin") assert.deepEqual(commit.normal.counts, commit.baseline.counts)
  }
  if (supportedLinux) {
    assert.equal(report.recorder?.name, "smthrs-observe", JSON.stringify(report.recorder))
    assert.deepEqual(report.commits.map(({ normal }) => normal.counts), [1, 0, 1].map((hit) => ({
      hit, ran: 1 - hit, failed: 0, skipped: 0
    })), JSON.stringify(report.commits))
    assert.deepEqual(report.commits[1].normal.notReused?.map(({ reason, kept }) => ({ reason, kept })), [
      { reason: "app.txt changed", kept: true }
    ])
  }
  assert.equal(git(repository, "status", "--porcelain"), "")
}

/** The exact published Node binaries, installed with no lifecycle scripts or workspace dependencies. */
const installRuntimes = async (root, environment) => {
  const prefix = join(root, "runtimes")
  const versions = { floor: "22.19.0", node18: "18.20.8", node20: "20.19.5" }
  const binaries = Object.entries(versions).map(([alias, version]) => `${alias}@npm:node-linux-${process.arch}@${version}`)
  const result = await run("npm", [
    "install", "--prefix", prefix, "--ignore-scripts", "--no-audit", "--no-fund", ...binaries
  ], { cwd: root, env: environment })
  assert.equal(result.status, 0, result.stderr)
  return Object.fromEntries(Object.entries(versions).map(([alias, version]) => {
    const bin = join(prefix, "node_modules", alias, "bin")
    const env = { ...environment, PATH: [bin, environment.PATH].join(delimiter) }
    assert.equal(execFileSync("node", ["-p", "process.versions.node"], { env, encoding: "utf8" }).trim(), version)
    return [alias, env]
  }))
}

/**
 * A workflow step's command and environment as a runner runs them: each `${{ }}`
 * expression replaced by its value in `values`. An expression with no value
 * fails here, by name, before any of it reaches a shell.
 */
const runnerStep = (step, values) => {
  const fill = (text) =>
    String(text).replace(/\$\{\{\s*(.*?)\s*\}\}/g, (_, expression) => {
      assert.ok(Object.hasOwn(values, expression), `the step uses \${{ ${expression} }}, which this test gives no value`)
      return values[expression]
    })
  return {
    run: fill(step.run),
    env: Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => [name, fill(value)]))
  }
}

const branchPush = "github.event_name == 'push' && github.ref_type == 'branch' && " +
  "github.event.repository.default_branch != '' && github.ref_name == github.event.repository.default_branch"
const cobuild = (setting, scope) =>
  `vars.SMITHERS_COBUILD == '${setting}' && vars.SMITHERS_CACHE_URL != '' && ` +
  `secrets.SMITHERS_CACHE_WRITE_TOKEN != '' && ${branchPush} && ${scope} || ''`
const runScope = cobuild("true", "format('github:{0}:{1}:{2}', github.repository, github.run_id, github.run_attempt)")
const branchScope = cobuild("commits", "format('github:{0}:branch:{1}', github.repository, github.ref_name)")
const namespace = "github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number) || " +
  "github.ref_name != github.event.repository.default_branch && format('run-{0}', github.run_id) || ''"
const stepValues = (temporary, event, extra = {}) => ({
  "runner.temp": temporary,
  "vars.SMITHERS_CACHE_URL": "",
  "secrets.SMITHERS_CACHE_READ_TOKEN": "",
  "secrets.SMITHERS_CACHE_WRITE_TOKEN": "",
  [namespace]: event === "pull_request" ? "pr-7" : "",
  [runScope]: "",
  [branchScope]: "",
  ...extra
})

const runnerEnvironment = (environment, temporary, repository, event, id) => {
  const pr = event === "pull_request"
  return {
    ...environment,
    CI: "true",
    GITHUB_ACTIONS: "true",
    GITHUB_EVENT_NAME: event,
    GITHUB_SHA: git(repository, "rev-parse", "HEAD").trim(),
    GITHUB_REF: pr ? "refs/pull/7/merge" : "refs/heads/main",
    GITHUB_REF_NAME: pr ? "7/merge" : "main",
    GITHUB_REF_TYPE: "branch",
    GITHUB_BASE_REF: pr ? "main" : "",
    GITHUB_HEAD_REF: pr ? "topic" : "",
    GITHUB_REPOSITORY: "example/fixture",
    GITHUB_WORKSPACE: repository,
    GITHUB_RUN_ID: String(5000 + id),
    GITHUB_RUN_NUMBER: String(id),
    GITHUB_RUN_ATTEMPT: "1",
    RUNNER_OS: "Linux",
    RUNNER_TEMP: temporary
  }
}

const execute = async (step, repository, env, extra = {}, expected = 0) => {
  const filled = runnerStep(step, stepValues(env.RUNNER_TEMP, env.GITHUB_EVENT_NAME, extra))
  const results = join(env.RUNNER_TEMP, `results-${env.GITHUB_RUN_ID}.json`)
  const result = await run("bash", ["-e", "-c", `${filled.run} --results-file "$1"`, "bash", results], {
    cwd: repository, env: { ...env, ...filled.env }
  })
  assert.equal(result.status, expected, `${filled.run}\n${result.stdout}\n${result.stderr}`)
  if (expected !== 0) assert.match(result.stdout + result.stderr, /command failed \(exit 41\)/)
  assert.ok(existsSync(results), result.stderr)
  return JSON.parse(readFileSync(results, "utf8"))
}

let registry
before(async () => {
  registry = await releaseRegistry(packs, entries)
})
after(async () => {
  await registry.close()
  if (given === undefined) rmSync(packs, { recursive: true, force: true })
})

for (const way of ways) {
  describe(way.name, { skip: way.skip ?? false }, () => {
    let root
    let repository
    let environment

    const attempt = (...args) => {
      const [command, ...start] = way.start
      return run(command, [...start, ...args], { cwd: repository, env: environment })
    }

    const smithersCi = async (...args) => {
      const result = await attempt(...args)
      assert.equal(result.status, 0, `${way.start.join(" ")} ${args.join(" ")}\n${result.stdout}\n${result.stderr}`)
      return result.stdout
    }

    before(() => {
      root = realpathSync(mkdtempSync(join(tmpdir(), "smithers-ci-stranger-")))
      const home = join(root, "home")
      mkdirSync(home)
      // Bun drops the last path segment of a registry URL with no trailing slash.
      writeFileSync(join(home, ".npmrc"), `@smthrs:registry=${registry.url}/\n`)
      // bunx keeps its install in the temporary directory, under the tarball's path, and reuses it.
      const temporary = join(root, "tmp")
      mkdirSync(temporary)
      repository = repositoryIn(root)
      environment = {
        HOME: home,
        PATH: [toolDirectory(root, way.tools()), "/usr/bin", "/bin"].join(delimiter),
        TMPDIR: temporary
      }
    })
    after(() => rmSync(root, { recursive: true, force: true }))

    it("prints its packed version", async () => {
      assert.equal((await smithersCi("--version")).trim(), packed.version)
    })

    it("prints its help", async () => {
      assert.match(await smithersCi("--help"), /smithers-ci <subcommand>/)
    })

    it("prints what the repository's CI runs", async () => {
      assert.match(await smithersCi("inventory"), /\$ sh check\.sh/)
    })

    const replay = supportedLinux ? "reuses results only across documentation changes" : "replays the four commits"
    it(way.replays ? replay : "refuses the replay and names Node", async () => {
      if (!way.replays) {
        const result = await attempt("replay", "--commits", "2", "--json")
        assert.equal(result.status, 3, result.stderr)
        assert.match(result.stderr, /needs Node\.js 22\.19 or newer/)
        return
      }
      checkReuse(JSON.parse(await smithersCi("replay", "--commits", "3", "--json")), repository)
    })

    if (way.applies) {
      let runtimes
      const runtime = async () => runtimes ??= await installRuntimes(root, environment)
      const checkedWorkflow = async (checkout, temporary) => {
        commit(checkout, "apply")
        const generated = parse(readFileSync(join(checkout, appliedPath), "utf8"))
        const { steps } = generated.jobs.ci
        const setup = steps.find((step) => step.name === "Keep the CLI on its own Node")
        const check = steps.find((step) => step.name === "Generated files are up to date")
        const spec = `smithers-ci@${packed.version}`
        assert.ok(setup?.run.includes(`@smthrs/cli@${packed.version} ${spec}`))
        assert.ok(steps.indexOf(check) > steps.indexOf(setup))
        assert.equal(check.run, 'node "$RUNNER_TEMP"/smithers-cli/node_modules/.bin/smithers-ci apply --check')
        // Only the unscoped package needs a tarball URL. The local registry serves the CLI pin.
        const runner = { cwd: checkout, env: { ...environment, RUNNER_TEMP: temporary } }
        const launch = runnerStep(setup, {}).run.replace(spec, `${registry.url}/tarballs/${packed.filename}`)
        const installed = await run("bash", ["-e", "-c", launch], runner)
        assert.equal(installed.status, 0, installed.stdout + installed.stderr)
        const drift = () => run("bash", ["-e", "-c", runnerStep(check, {}).run], runner)
        const result = await drift()
        assert.equal(result.status, 0, result.stdout + result.stderr)
        assert.match(result.stdout, /the generated files are up to date/)
        return { generated, drift }
      }
      const apply = async (temporary) => {
        await smithersCi("apply")
        return checkedWorkflow(repository, temporary)
      }

      if (supportedLinux) {
        it("records reads when the install is under /tmp and outside PATH", async () => {
          const install = mkdtempSync("/tmp/smithers-ci-install-")
          try {
            const installed = await run("npm", [
              "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefix", install, tarball
            ], { cwd: install, env: environment })
            assert.equal(installed.status, 0, installed.stderr)
            const entry = join(install, "node_modules/smithers-ci/bin/smithers-ci.mjs")
            const result = await run(process.execPath, [entry, "replay", "--commits", "3", "--json"], {
              cwd: repository, env: environment
            })
            assert.equal(result.status, 0, result.stderr)
            checkReuse(JSON.parse(result.stdout), repository)
          } finally {
            rmSync(install, { recursive: true, force: true })
          }
        })

        it("replays the same history with the installed CLI on Node 22.19.0", async () => {
          const [command, ...start] = way.start
          const result = await run(command, [...start, "replay", "--commits", "3", "--json"], {
            cwd: repository, env: (await runtime()).floor
          })
          assert.equal(result.status, 0, result.stderr)
          checkReuse(JSON.parse(result.stdout), repository)
        })
      }

      it("checks the applied files, reuses a warm result, and rejects stale targets", async () => {
        const temporary = join(root, "runner-temp")
        mkdirSync(temporary)
        const { generated, drift } = await apply(temporary)
        const step = generated.jobs.ci.steps.find((entry) => entry.run?.includes("/.bin/smthrs ci "))
        assert.ok(step)
        for (const id of [1, 2]) {
          const env = runnerEnvironment(environment, temporary, repository, "push", id)
          const record = await execute(step, repository, env)
          assert.deepEqual(record.results.map(({ status }) => status), [id === 1 ? "ran" : "hit"])
          assert.ok(existsSync(join(temporary, "smithers-ci", "cache")), "the run keeps results under runner.temp")
        }
        const original = readFileSync(join(repository, sourcePath), "utf8")
        commit(repository, "edit upstream", { [sourcePath]: original.replace("sh check.sh", "cat app.txt") })
        const stale = await drift()
        assert.equal(stale.status, 1, stale.stdout + stale.stderr)
        assert.match(stale.stdout + stale.stderr, /\.smithers\/WORKSPACE\.smithers is out of date: run smithers-ci apply/)
      })

      it("checks and runs a pnpm-only checkout without changing its package manager", async () => {
        const sample = join(root, "pnpm")
        const temporary = join(sample, "runner temp")
        mkdirSync(temporary, { recursive: true })
        const checkout = repositoryIn(sample)
        commit(checkout, "pin pnpm", {
          "package.json": JSON.stringify({
            name: "fixture",
            packageManager: "pnpm@11.25.0",
            devEngines: { packageManager: { name: "pnpm", onFail: "error" } }
          })
        })
        const applied = await run("npx", ["--yes", "--prefix", temporary, "--package", tarball, "smithers-ci", "apply"], {
          cwd: checkout, env: environment
        })
        assert.equal(applied.status, 0, applied.stdout + applied.stderr)
        const { generated } = await checkedWorkflow(checkout, temporary)
        const { steps } = generated.jobs.ci
        const setup = steps.find((entry) => entry.uses?.startsWith("pnpm/action-setup@"))
        assert.equal(setup?.with.version, "11.25.0")
        const step = steps.find((entry) => entry.run?.includes("/.bin/smthrs ci "))
        assert.ok(step)
        const record = await execute(step, checkout, runnerEnvironment(environment, temporary, checkout, "push", 1))
        assert.deepEqual(record.results.map(({ status }) => status), ["ran"])
        assert.equal(git(checkout, "status", "--porcelain"), "")
      })

      if (supportedLinux) {
        it("keeps the packed CLI on the runner Node and runs project checks on Node 18 and 20 for both events", async () => {
          const check = `node -e "process.exit(process.versions.node.split('.')[0] === '\${{ matrix.node }}' ? 0 : 9)"`
          commit(repository, "a two-event matrix", { [sourcePath]: [
            "name: CI",
            "on: [push, pull_request]",
            "jobs:",
            "  test:",
            "    runs-on: ubuntu-latest",
            "    strategy:",
            "      matrix:",
            "        node: [18, 20]",
            "    steps:",
            "      - uses: actions/checkout@v4",
            "      - uses: actions/setup-node@v4",
            "        with:",
            "          node-version: ${{ matrix.node }}",
            `      - run: ${JSON.stringify(check)}`,
            "      - if: github.event_name == 'push'",
            "        run: exit 41",
            ""
          ].join("\n") })
          await smithersCi("apply")
          commit(repository, "apply")
          const generated = parse(readFileSync(join(repository, appliedPath), "utf8"))
          assert.deepEqual(generated.on, ["pull_request", "push"])
          const { steps, strategy } = generated.jobs.ci
          const setup = steps.find((step) => step.name === "Keep the CLI on its own Node")
          const drift = steps.find((step) => step.name === "Generated files are up to date")
          const selectNode = steps.find((step) => step.with?.["node-version"] === "${{ matrix.version-node }}")
          const executeStep = steps.find((step) => step.run?.includes("/.bin/smthrs ci "))
          assert.ok(setup?.run.includes(`@smthrs/cli@${packed.version}`))
          const spec = `smithers-ci@${packed.version}`
          assert.ok(setup.run.includes(spec))
          assert.ok(steps.indexOf(drift) > steps.indexOf(setup))
          assert.ok(steps.indexOf(selectNode) > steps.indexOf(drift))
          assert.ok(steps.indexOf(executeStep) > steps.indexOf(selectNode))
          assert.deepEqual(strategy.matrix.include.map((leg) => leg["version-node"]), [18, 20])
          for (const leg of strategy.matrix.include) {
            const temporary = join(root, `leg-${leg.leg}`)
            mkdirSync(temporary)
            const runner = { cwd: repository, env: { ...environment, RUNNER_TEMP: temporary } }
            const launch = runnerStep(setup, {}).run.replace(spec, `${registry.url}/tarballs/${packed.filename}`)
            const installed = await run("bash", ["-e", "-c", launch], runner)
            assert.equal(installed.status, 0, installed.stdout + installed.stderr)
            const checked = await run("bash", ["-e", "-c", runnerStep(drift, {}).run], runner)
            assert.equal(checked.status, 0, checked.stdout + checked.stderr)
            assert.match(checked.stdout, /the generated files are up to date/)
            const project = (await runtime())[`node${leg["version-node"]}`]
            for (const [id, event, expected] of [[1, "pull_request", 0], [2, "push", 1]]) {
              const env = runnerEnvironment(project, temporary, repository, event, id)
              const record = await execute(executeStep, repository, env, { "matrix.leg": leg.leg }, expected)
              const version = leg["version-node"]
              assert.deepEqual(record.results.map(({ label, status }) => [label, status]), [
                [`//:ci.yml-test-1--${version}`, "ran"],
                [`//:ci.yml-test-2--${version}`, event === "push" ? "failed" : "ran"]
              ])
            }
          }
        })

        it("recognizes both strict cobuild expressions only in a protected publisher", async () => {
          commit(repository, "a confined workspace check", {
            [sourcePath]: [
              "name: CI",
              "on: [push, pull_request]",
              "jobs:",
              "  test:",
              "    runs-on: ubuntu-latest",
              "    steps:",
              "      - uses: actions/checkout@v4",
              "      - run: npm run test --workspaces --if-present",
              "        env:",
              "          SMITHERS_COBUILD_OFFLINE: 'true'",
              ""
            ].join("\n"),
            "package.json": JSON.stringify({ name: "fixture", private: true, workspaces: ["packages/*"] }),
            "package-lock.json": "{}\n",
            "packages/a/package.json": JSON.stringify({ name: "a", scripts: { test: "node -e 0" } }),
            "packages/b/package.json": JSON.stringify({ name: "b", scripts: { test: "node -e 0" } })
          })
          const temporary = join(root, "publish temp")
          mkdirSync(temporary)
          const { generated } = await apply(temporary)
          const publisher = generated.jobs["cache-publish"]
          assert.equal(publisher.environment, "cache-publish")
          assert.equal(publisher.needs, "ci")
          assert.ok(publisher.if.includes(branchPush))
          assert.ok(publisher.if.includes("vars.SMITHERS_CACHE_PUBLISH == github.repository"))
          assert.ok(!JSON.stringify(generated.jobs.ci).includes("secrets.SMITHERS_CACHE_WRITE_TOKEN"))
          const step = publisher.steps.find((entry) => entry.run?.includes("/.bin/smthrs ci "))
          assert.equal(step.if, "runner.os == 'Linux'")
          for (const [context, domain] of [["", ""], ["github:example/fixture:123:1", ""], ["", "github:example/fixture:branch:main"]]) {
            const values = stepValues(root, "push", { [runScope]: context, [branchScope]: domain })
            const { env } = runnerStep(step, values)
            assert.equal(env.SMITHERS_COBUILD_CONTEXT, context)
            assert.equal(env.SMITHERS_COBUILD_DOMAIN, domain)
            delete values[branchScope]
            assert.throws(() => runnerStep(step, values), /gives no value/)
          }
        })
      }
    }
  })
}
