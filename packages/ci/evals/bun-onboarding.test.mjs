// node --test packages/ci/evals/bun-onboarding.test.mjs
// Optionally read a report from an isolated rehearsal. Never run SDK code here.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { test } from "node:test"

const read = path => readFileSync(new URL("../../../" + path, import.meta.url), "utf8")
const sdk = "packages/smithers/build/build-cli/bun/examples/"
const skills = [".agents/skills/smithers-ci/SKILL.md", "packages/smithers/skills/smithers/SKILL.md"].map(read)
const command = skill => skill.match(/^ +bun run smithers-bun optimize --jobs=4 --test-edit=.+$/m)[0].trim()

test("both onboarding paths use the same pinned CLI and all three edit types", () => {
  const pins = skills.map(skill => skill.match(/@smthrs\/bun-workspace@https:\/\/codeload\.github\.com\/smithersai\/smithers\/tar\.gz\/([a-f0-9]{40}) /)[1])
  assert.equal(pins[0], pins[1])
  assert.equal(command(skills[0]), command(skills[1]))
  assert.match(command(skills[0]), /--test-edit=packages\/web-sdk\/tests\/\S+ --source-edit=packages\/web-sdk\/src\/\S+ --shared-edit=packages\/share-envelope\/src\//)
  for (const skill of skills)
    assert.match(skill, /## Optimize Bun onboarding[\s\S]*profile-optimization.json[\s\S]*failure detection block activation/)
})

test("the SDK example tracks both warm bottlenecks and guards their scripts", () => {
  const { checks } = JSON.parse(read(sdk + "tinycloud.json"))
  const { sha256 } = JSON.parse(read(sdk + "index.json")).find(entry => entry.config === "tinycloud.json")
  assert.equal(checks["node-floor"].workspaceSources, true)
  for (const [name, script, dependency] of [
    ["node-floor", "check-node-floor", "packages/sdk-rs/packages/node"],
    ["exports", "check-package-exports-exist", "packages/web-sdk"]
  ]) {
    const check = checks[name]
    assert.equal(check.offline, true)
    assert.ok(check.after.includes(dependency))
    for (const suffix of [".mjs", ".test.mjs"]) {
      const path = ".github/scripts/" + script + suffix
      assert.ok(check.inputs.includes(path))
      assert.match(sha256[path], /^[a-f0-9]{64}$/)
    }
  }
})

const report = process.env.SMITHERS_SDK_PROFILE
if (report) test("SDK onboarding on the 154-file revision saves time without dropping coverage", t => {
  const { complete, phases, checks, edits } = JSON.parse(readFileSync(report, "utf8"))
  assert.equal(complete, true)
  const suite = phase => phases[phase].rows.find(row => row.tests).tests
  assert.equal(suite("fresh").executed, 154)
  assert.ok(suite("warm").reused > 0)
  for (const phase of ["prime", "control", "warm"]) {
    assert.deepEqual(suite(phase).outcomes, suite("fresh").outcomes)
    assert.equal(suite(phase).cases.fail, 0)
  }
  for (const label of ["ci#node-floor", "ci#exports"]) {
    assert.equal(phases.control.rows.find(row => row.label === label).status, "ran")
    assert.equal(checks.find(row => row.label === label).reused, true)
  }
  assert.equal(edits.failure.detected, true)
  for (const key of ["test-edit", "source-edit", "shared-edit", "fixed"]) {
    assert.equal(edits[key].coverage, "measured")
    assert.ok(edits[key].tests.cases.pass > 0)
  }
  assert.ok(phases.warm.wallMs < phases.control.wallMs, "investigate the warm critical path")
  for (const [kind, ms, goal] of [["warm", phases.warm.wallMs, 2000], ["test edit", edits["test-edit"].wallMs, 5000]]) {
    t.diagnostic(kind + " " + ms + " ms" + (ms > goal ? " exceeds investigation threshold " + goal + " ms" : ""))
  }
})
