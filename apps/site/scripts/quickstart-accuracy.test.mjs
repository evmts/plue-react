import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8")
const page = (name) => read(`../docs/app/pages/${name}.md`)

test("the quickstart follows the terminal landing, sign-in and repository admission controls", () => {
  const guide = page("quickstart")
  const landing = read("../../sh/src/ui/LandingView.ts")
  const app = read("../../sh/src/ui/App.ts")
  const routes = read("../../sh/src/ui/routes.ts")
  const links = new Map(
    [...landing.matchAll(/\.attr\("href", "([^"]+)"\)\s*\.children\("([^"]+)"\)/g)]
      .map(([, path, label]) => [label, path])
  )
  for (const [route, label] of [["/app", "Open a sandbox"], ["/host", "Host a repo"]]) {
    assert.ok(guide.includes(`[${label}](https://smithers.sh${route})`))
    assert.equal(links.get(label), route)
    assert.ok(routes.includes(`Route.make("${route}")`))
  }
  assert.match(guide, /Hosted Sandbox Preview[\s\S]*Sign in with GitHub[\s\S]*Drive/)
  assert.match(guide, /public GitHub repositories under 100 files and 4 MiB/i)
  assert.match(landing, /Public GitHub repositories under 100 files and 4 MiB/)
  for (const label of ["Sign in with GitHub", "Drive", "Release", "Continue", "Request to add repo", "Add repo", "Fork"]) {
    assert.ok(guide.includes(`**${label}**`), label)
    assert.ok(app.includes(`"${label}"`), label)
  }
  assert.doesNotMatch(guide + page("welcome"), /Get started for free|\*\*Home\*\*|Sign in to clone|Optional to read/)
})

test("personal flows, settings and chat belong to the separate web app", () => {
  for (const name of ["welcome", "quickstart", "flows", "commands", "settings", "operator"]) {
    assert.match(page(name), /apps\/mvp/, name)
    assert.doesNotMatch(page(name), /https:\/\/smithers\.sh\/app\/(?:flows|settings)/)
  }
})
