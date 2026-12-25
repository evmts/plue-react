import { installedPin } from "./public-install.mjs"
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const page = (name) => read(`../docs/app/pages/${name}.md`)

test("the CI guides start with free Linux replay and keep Cloud access invitation-only", () => {
  const guide = page("quickstart")
  const inventory = `npx --yes smithers-ci@${installedPin()} inventory`
  const replay = `npx --yes smithers-ci@${installedPin()} --commits 10`
  const steps = [
    "bwrap --ro-bind / / true",
    "bwrap --ro-bind / / --dev /dev --unshare-pid --proc /proc -- true",
    "git rev-list --first-parent --count --max-count=11 HEAD",
    inventory,
    replay
  ]
  const benchmark = read("../../../packages/ci/docs/getting-started/quickstart.md")
  for (const [i, step] of steps.entries()) {
    assert.ok(benchmark.includes(step), step)
    assert.ok(guide.includes(step), step)
    if (i) assert.ok(guide.indexOf(steps[i - 1]) < guide.indexOf(step), step)
  }
  for (const text of [guide, page("welcome"), page("self-host"), read("../docs/installation.mdx")]) {
    assert.match(text, /Linux/)
    assert.match(text, /bubblewrap/)
    assert.match(text, /free.*no signup/i)
    assert.ok(text.includes(`smithers-ci@${installedPin()} --commits 10`))
    assert.match(text, /invite-only.*private waitlist.*https:\/\/ci\.smithers\.sh\/invite/i)
    assert.doesNotMatch(text, /Hosted Sandbox Preview|Open a sandbox|Sign in with GitHub|smithers-ci@1\.0\.0-rc\.23/)
  }
  assert.ok(guide.includes("Node.js " + read("../../../.node-version").trim()))
  assert.match(guide, /history you trust/)
  assert.match(page("self-host"), /Homebrew host package is unreleased/)
  assert.match(page("local-quickstart"), /Linux VM or runner/)
})

test("personal flows, settings and chat belong to the separate web app", () => {
  for (const name of ["welcome", "quickstart", "flows", "commands", "settings", "operator"]) {
    assert.match(page(name), /apps\/mvp/, name)
    assert.doesNotMatch(page(name), /https:\/\/smithers\.sh\/app\/(?:flows|settings)/)
  }
})
