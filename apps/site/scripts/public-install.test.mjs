import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import test from "node:test"
import { installedPin, projections, publishedPin } from "./public-install.mjs"

const root = fileURLToPath(new URL("../../../", import.meta.url))
const registry = (latest, next) => async (name, tag) => ({
  version: tag === "next" ? next : latest,
  bin: { "smithers-ci": "ci", smthrs: "cli", smithers: "cli" },
  dependencies: { "@smthrs/cli": tag === "next" ? next : latest }
})

test("prefer stable, allow a preview during bootstrap and reject downgrades", async () => {
  const preview = "1.0.0-rc.9"
  assert.equal(await publishedPin(preview, registry("0.0.0", "1.0.0-rc.10")), "1.0.0-rc.10")
  assert.equal(await publishedPin(preview, registry("1.0.0", "2.0.0-rc.1")), "1.0.0")
  await assert.rejects(publishedPin("1.0.0", registry("0.0.0", preview)), /rollback/)
  await assert.rejects(publishedPin("1.0.1", registry("1.0.0", preview)), /rollback/)
})

test("partial publications, invalid tags and absent commands never update the pin", async () => {
  for (const bad of [{ version: "2.0.0" }, { bin: {} }, { dependencies: {} }, { version: "latest" }]) {
    const targets = bad.dependencies ? ["smithers-ci", "smthrs"] : ["smithers-ci", "@smthrs/cli", "smthrs"]
    for (const target of targets) {
      const get = async (name, tag) => ({
        ...await registry("1.0.0")(name, tag), ...(name === target ? bad : {})
      })
      await assert.rejects(publishedPin("1.0.0", get))
    }
  }
  assert.throws(() => projections(root, "latest"))
})

test("public install commands match and the next refresh preserves historical evidence", t => {
  const current = installedPin()
  const next = "99.1.0-rc.7"
  const dir = mkdtempSync(join(tmpdir(), "install-pin-"))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual([...projections(root, current).keys()], [])
  const runtime = projections(root, current, "99.9.9")
  for (const path of ["packages/ci/scripts/npm-readme.md", "packages/ci/docs/reference/cli.md",
    "apps/site/docs/app/pages/quickstart.md", "apps/site/public/llms-full.txt", "packages/ci/README.md"]) {
    assert.ok(runtime.get(path)?.includes("99.9.9"), path)
  }
  const llms = "apps/site/public/llms-full.txt"
  const floor = readFileSync(join(root, llms), "utf8").match(/Node [\d.]+\+ & jj/)?.[0]
  assert.ok(floor && runtime.get(llms).includes(floor))
  assert.throws(() => projections(root, current, "lts/*"))
  const changed = projections(root, next)
  for (const path of [
    "apps/site/src/data/project.json", "apps/site/public/docs/local-quickstart.md",
    "packages/ci/docs/README.md", "packages/ci/docs/getting-started/quickstart.md",
    "apps/site/public/llms-full.txt", "packages/ci/evals/customer-onboarding/prompt.ts", "README.md"
  ]) assert.ok(changed.get(path)?.includes(next), path)
  // Manual commands follow the published pin. Each agent prompt resolves one
  // preview and checks the launcher separately from the workflow runtime.
  function checkPreview(text, copies, path) {
    assert.equal(text.match(/npm view smithers-ci@next version/g)?.length, copies, path)
    assert.equal(text.match(/smithers-ci@next/g)?.length, copies, path)
    assert.equal(text.match(/npm view "smithers-ci@\$preview" engines\.node/g)?.length, copies, path)
    assert.equal(text.match(/--prefix "\$tool" "smithers-ci@\$preview"/g)?.length, copies, path)
  }
  for (const path of ["packages/ci/docs/README.md", "packages/ci/docs/getting-started/quickstart.md"]) {
    assert.equal(runtime.has(path), false, path)
    const updated = changed.get(path)
    assert.ok(updated.includes(`npx --yes smithers-ci@${next} --commits 10`), path)
    checkPreview(updated, 1, path)
  }
  for (const path of ["packages/ci/scripts/site/onboarding-prompt.md", "packages/ci/docs/splash/index.html"]) {
    const original = readFileSync(join(root, path), "utf8")
    const copies = path.endsWith(".html") ? 2 : 1
    checkPreview(original, copies, path)
    const command = pin => `<code>npx --yes smithers-ci@${pin} --commits 10 --json</code>`
    if (path.endsWith(".html")) {
      assert.ok(original.includes(command(current)))
      assert.equal(changed.get(path), original.replace(command(current), command(next)))
      assert.doesNotMatch(original.replace(command(current), ""), /smithers-ci@(?:latest|v?\d)/, path)
    } else {
      assert.doesNotMatch(original, /smithers-ci@(?:latest|v?\d)/, path)
      assert.equal(changed.has(path), false, path)
    }
    assert.equal(runtime.has(path), false, path)
  }
  for (const [path, text] of changed) {
    mkdirSync(dirname(join(dir, path)), { recursive: true })
    writeFileSync(join(dir, path), text)
  }
  const history = text => text.split("## Historical release evidence")[1]
  assert.equal(history(changed.get("PRERELEASE.md")), history(readFileSync(join(root, "PRERELEASE.md"), "utf8")))
  assert.equal(installedPin(dir), next)
  assert.equal(projections(dir, next).size, 0)
})
