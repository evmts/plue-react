import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import test from "node:test"

test("the CI image installs and verifies the Linux target sandbox and Smithers CLI", () => {
  const recipe = readFileSync(new URL("../sandbox/Dockerfile", import.meta.url), "utf8").replace(/\\\n/g, " ")
  const commands = recipe.split("\n").filter(line => line.startsWith("RUN "))
  assert.ok(commands.some(command => /apt-get install[^&]*\bbubblewrap\b/.test(command)))
  for (const tool of ["bwrap", "smthrs", "git", "npm", "pnpm", "bun"]) {
    assert.ok(commands.some(command => command.includes(`&& ${tool} --version`)), tool)
  }
})

test("a private checkout still gives terminal users the system tmux settings", () => {
  const recipe = readFileSync(new URL("../sandbox/Dockerfile", import.meta.url), "utf8")
  assert.match(recipe, /^COPY --chmod=0644 tmux\.conf \/etc\/tmux\.conf$/m)
})
