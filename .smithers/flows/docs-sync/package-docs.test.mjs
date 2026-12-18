import assert from "node:assert/strict"
import { execFile } from "node:child_process"
import { promisify } from "node:util"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { legacySites } from "./package-docs.mjs"
import { libraryPackages, repoRoot } from "../../../packages/repo-targets/scripts/workspace-packages.mjs"

const pack = promisify(execFile)
const packages = libraryPackages().filter(({ manifest }) => !manifest.private)
let count = 0
const unpublishedClaim = /not (?:yet )?on npm|not (?:yet )?published to npm|not on the npm registry/i
// The retired docs sites answer only with a redirect to a docs folder, which
// drops the page a link named (#3902). Link the docs file on GitHub instead.
const retiredDocsHost = new RegExp(String.raw`https?://(?:${legacySites.map(([slug]) => slug).join("|")})\.smithers\.sh\b`)
const check = async ({ dir, name }) => {
  const { stdout } = await pack("npm", ["pack", "--dry-run", "--json", "--ignore-scripts", "--workspaces=false", "--offline"], { cwd: join(repoRoot, dir), encoding: "utf8", maxBuffer: 16 * 1024 * 1024 })
  // npm 12 keys reports by package name. Earlier npm versions return an array.
  const tarballs = Object.values(JSON.parse(stdout))
  assert.equal(tarballs.length, 1, `${dir}: expected one tarball`)
  assert.equal(tarballs[0].name, name, `${dir}: unexpected package`)
  const files = tarballs[0].files.map(({ path }) => path)
  assert.ok(files.includes("README.md"), `${dir}: README.md missing from tarball`)
  if (existsSync(join(repoRoot, dir, "docs"))) assert.ok(files.some((path) => path.startsWith("docs/")), `${dir}: docs/ missing from tarball`)
  // Every package here is published, and npm shows its README: the pages it
  // ships must not tell readers it is unpublished (#3910).
  for (const path of files.filter((path) => path.endsWith(".md") && !path.endsWith("CHANGELOG.md"))) {
    const text = readFileSync(join(repoRoot, dir, path), "utf8")
    assert.doesNotMatch(text, unpublishedClaim, `${dir}/${path} says a published package is not on npm`)
    assert.doesNotMatch(text, retiredDocsHost, `${dir}/${path} links a retired <slug>.smithers.sh docs site`)
  }
  console.log(`PASS ${dir}`)
  count++
}
// Bound concurrent pack processes; every tarball still receives the same checks.
for (let offset = 0; offset < packages.length; offset += 4) {
  const results = await Promise.allSettled(packages.slice(offset, offset + 4).map(check))
  for (const result of results) if (result.status === "rejected") throw result.reason
}
console.log(`${count} published package tarballs passed`)
