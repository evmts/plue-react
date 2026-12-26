import assert from "node:assert/strict"
import { test } from "node:test"
import yaml from "yaml"
import { localInstall, sourceCheck, verifySourceCheck, workflow } from "./source-check.mjs"

test("every generated Linux leg runs the isolated syntax check alongside Commander", async () => {
  await import("vibelang/register")
  const { ci } = await import("../../../packages/ci/src/contract/Inventory.vibe")
  const { assemble } = await import("../../../packages/ci/src/inventory/Draft.vibe")
  const { readWorkflow } = await import("../../../packages/ci/src/inventory/GithubActions.vibe")
  const { planSteps } = await import("../../../packages/ci/src/generate/Steps.vibe")
  const { legsPath, renderFiles, workflowPath } = await import("../../../packages/ci/src/generate/Render.ts")
  const versions = ["22.x", "24.x", "26.x"]
  const tests = JSON.stringify({
    on: ["push"],
    jobs: {
      test: {
        "runs-on": "${{ matrix.os }}",
        strategy: { matrix: { "node-version": versions, os: ["ubuntu-latest", "macos-latest"] } },
        steps: [
          { uses: "actions/checkout@v7" },
          { uses: "actions/setup-node@v7", with: { cache: "npm", "node-version": "${{ matrix.node-version }}" } },
          { run: "npm ci" },
          { run: "npm test" },
          { run: "npm run check" }
        ]
      }
    }
  })
  const inventory = ci(assemble("project/fixture", "a".repeat(40), [
    readWorkflow(".github/workflows/tests.yml", tests, { applied: true }),
    readWorkflow(workflow, sourceCheck(tests), { applied: true })
  ]))
  const plan = planSteps(inventory).success
  const files = renderFiles(inventory, plan, {}, () => planSteps(inventory, false)).success
  const read = (path) => files.find((file) => file.path === path).content
  const job = yaml.parse(read(workflowPath)).jobs.ci
  const install = job.steps.find((step) => step.name === "Keep the CLI on its own Node").run
  const local = localInstall(install)
  assert.doesNotMatch(local, /npm install|@smthrs\/cli@|smithers-ci@/)
  assert.match(local, /"\$SMITHERS_RECORDER_CLI" "\$directory\/node_modules\/\.bin\/smthrs"/)
  assert.match(local, /"\$SMITHERS_RECORDER_CI" "\$directory\/node_modules\/\.bin\/smithers-ci"/)
  const alone = localInstall(install.replace(/ smithers-ci@\S+/, ""))
  assert.match(alone, /SMITHERS_RECORDER_CLI/)
  assert.doesNotMatch(alone, /SMITHERS_RECORDER_CI"/)
  const unexpected = install.replace(" smithers-ci@", " smithers-ci@other-")
  assert.equal(localInstall(unexpected), unexpected)
  const linux = job.strategy.matrix.include.filter((leg) => leg.os === "ubuntu-latest")
  assert.deepEqual(linux.map((leg) => leg["version-node"]).sort(), versions)
  for (const leg of linux) {
    const version = leg["version-node"]
    const label = `recorder-source.yml-syntax-1--${version}`
    const rows = read(legsPath).split("\n")
    assert.ok(rows.includes(`${leg.leg} //:${label}`))
    assert.ok(rows.includes(`${leg.leg} //:tests.yml-test-3--${version}--ubuntu-latest`))
    const check = plan.targets.find((row) => row.label === label)
    assert.equal(check.rule, "check")
    assert.deepEqual(check.dependencies, [])
    assert.match(check.script, /node --check lib\/error\.js/)
    assert.doesNotMatch(check.script, /\bGITHUB_(RUN_ID|RUN_NUMBER|SHA|WORKFLOW_SHA)\b/)
  }
})

test("only the same completed check can establish reuse, and no Commander check can disappear", () => {
  const leg = { os: "ubuntu-latest", "version-node": "26.x" }
  const label = "//:recorder-source.yml-syntax-1--26.x"
  const original = ["1", "2", "3", "4-check-type-js", "4-check-type-ts", "4-check-lint", "4-check-format", "5"]
    .map((step) => ({ label: `//:tests.yml-test-${step}--26.x--ubuntu-latest`, status: "ran" }))
  const events = (...rows) => rows.map((row) => JSON.stringify(row)).join("\n")
  const ran = { label, status: "ran" }
  const hit = { label, status: "hit" }
  const first = verifySourceCheck(events(...original, { label, status: "running" }, ran), leg)
  assert.equal(verifySourceCheck(events(...original, hit), leg, first), label)
  assert.throws(() => verifySourceCheck(events(...original, hit), leg))
  assert.throws(() => verifySourceCheck(events(...original, ran, { label: "//:other", status: "hit" }), leg, first))
  assert.throws(() => verifySourceCheck(events(...original, ran, hit), leg, first))
  assert.throws(() => verifySourceCheck(events(...original.slice(1), hit), leg, first))
  assert.throws(() => verifySourceCheck(events(...original, hit), leg, "//:different"))
})
