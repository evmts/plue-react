// Create isolated input copies. No build, install or checkout of the user’s
// working tree. Run only in a disposable Linux environment without secrets.
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, readdirSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { strict as assert } from "node:assert"

const revisions = {
  "dtolnay/itoa": "9339ca99a43c550b5ee36e2afe524d1c90413461",
  "google/go-cmp": "d48f6b5daa4acf1fa41cd641c703d4986c5870f8",
  "Hejsil/zig-clap": "5289e0753cd274d65344bef1c114284c633536ea",
  "pallets/click": "656c391b60c93f2cb052967f7e9c66a8d678900d"
}
const examples = resolve("examples")
const comparison = resolve("comparison")
mkdirSync(examples)
mkdirSync(comparison)
for (const [repo, commit] of Object.entries(revisions)) {
  const dir = repo.split("/")[1]
  const cwd = join(examples, dir)
  mkdirSync(cwd)
  const git = (...args) => execFileSync("git", args, { cwd, encoding: "utf8" })
  git("init", "-q")
  git("fetch", "-q", "--depth=1", "https://github.com/" + repo + ".git", commit)
  git("checkout", "-q", "--detach", "FETCH_HEAD")
  assert.equal(git("rev-parse", "HEAD").trim(), commit)
  const files = git("ls-files", "-z").split("\0").filter(Boolean)
  writeFileSync(cwd + ".json", JSON.stringify(files))
}
for (const [from, to] of [
  ["itoa/src", "rust/src"], ["itoa/tests", "rust/tests"], ["go-cmp/cmp", "cmp"],
  ["zig-clap/clap", "zig/clap"], ["zig-clap/clap.zig", "zig/clap.zig"],
  ["click/src", "python/src"], ["click/tests", "python/tests"]
]) cpSync(join(examples, from), join(comparison, to), { recursive: true })
const fixtures = join(import.meta.dirname, "fixtures")
for (const name of readdirSync(fixtures, { recursive: true })) {
  if (!name.endsWith(".in")) continue
  const target = name === "Cargo.lock.in" ? join(examples, "itoa/Cargo.lock") : join(comparison, name.slice(0, -3))
  mkdirSync(dirname(target), { recursive: true })
  cpSync(join(fixtures, name), target)
}
writeFileSync(join(examples, ".smithers-benchmark"), "disposable\n")
