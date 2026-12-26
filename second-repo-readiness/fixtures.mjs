// Ten synthetic TypeScript repositories. They are made up for this pilot: none
// is, or copies, a real project. Every one works offline with no packages.
import { spawnSync } from "node:child_process"
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const checkout = "      - uses: actions/checkout@v4\n"
const job = (id, body, runner = "ubuntu-latest") => `  ${id}:\n    runs-on: ${runner}\n${body}`
const steps = (text, before = "") => `${before}    steps:\n${checkout}${text}`
const run = (command) => `      - run: ${command}\n`
const workflow = (...jobs) => `name: ci\non: [pull_request]\njobs:\n${jobs.join("")}`
const lock = JSON.stringify({ name: "fixture", version: "1.0.0", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", version: "1.0.0" } } }, null, 2)
const manifest = JSON.stringify({ name: "fixture", version: "1.0.0", private: true, type: "module",
  scripts: { build: "node scripts/build.ts", test: "node --test test/*.test.ts" } }, null, 2)

const base = {
  "package.json": manifest,
  "package-lock.json": lock,
  ".gitignore": "dist\n",
  "src/add.ts": "export const add = (a: number, b: number): number => a + b\n",
  "scripts/build.ts": "import { mkdirSync, writeFileSync } from \"node:fs\"\nimport { add } from \"../src/add.ts\"\nmkdirSync(\"dist\", { recursive: true })\nwriteFileSync(\"dist/sum.json\", JSON.stringify(add(1, 2)))\n",
  "test/add.test.ts": "import assert from \"node:assert/strict\"\nimport { test } from \"node:test\"\nimport { add } from \"../src/add.ts\"\ntest(\"adds\", () => assert.equal(add(1, 2), 3))\n"
}
const ci = (text) => ({ ".github/workflows/ci.yml": text })
const install = run("npm ci")

export const fixtures = [
  { name: "r01-single-job", files: ci(workflow(job("test", steps(install + run("npm test"))))) },
  { name: "r02-matrix-and-release", files: {
    ...ci(workflow(
      job("build", steps(run("npm run build"))),
      job("test", "    needs: build\n    strategy:\n      matrix:\n        part: [one, two]\n" + steps(run("npm test -- --test-name-pattern=adds # ${{ matrix.part }}"))))),
    ".github/workflows/release.yml": `name: release\non:\n  push:\n    tags: ["v*"]\njobs:\n${job("publish", steps("      - run: npm publish\n        env:\n          NODE_AUTH_TOKEN: \${{ secrets.EXAMPLE_TOKEN }}\n"))}`
  } },
  { name: "r03-secret", files: ci(workflow(job("test", steps("      - run: npm test\n        env:\n          EXAMPLE_KEY: ${{ secrets.EXAMPLE_KEY }}\n")))) },
  { name: "r04-service-and-dependent", files: ci(workflow(
    job("integration", steps(run("npm test"), "    services:\n      db:\n        image: postgres:17\n")),
    job("report", "    needs: integration\n" + steps(run("npm run build"))))) },
  { name: "r05-missing-tool", files: ci(workflow(job("test", steps("      - uses: denoland/setup-deno@v2\n        with:\n          deno-version: v2.9.6\n" + run("npm test"))))) },
  { name: "r06-short-history", commits: 6, files: ci(workflow(job("test", steps(run("npm test"))))) },
  { name: "r07-other-system", files: ci(workflow(
    job("test", steps(run("npm test"))), job("mac", steps(run("npm test")), "macos-latest"))) },
  { name: "r08-missing-lockfile", files: { "package-lock.json": undefined, ...ci(workflow(job("test", steps(install + run("npm test"))))) } },
  // The test needs a variable no workflow declares. No static rule here covers it.
  { name: "r09-undeclared-variable", files: {
    ...ci(workflow(job("test", steps(run("npm test"))))),
    "test/add.test.ts": "import assert from \"node:assert/strict\"\nimport { test } from \"node:test\"\ntest(\"has its endpoint\", () => assert.ok(process.env.EXAMPLE_ENDPOINT))\n"
  } },
  { name: "r10-harmless-actions", files: ci(workflow(job("test", steps(
    "      - uses: actions/setup-node@v4\n        with:\n          node-version: 26\n" + run("npm run build") + run("npm test") +
    "      - uses: actions/upload-artifact@v4\n        with:\n          name: dist\n          path: dist\n")))) }
]

const git = (root, args, date = "2026-01-01T00:00:00Z") => {
  const made = spawnSync("git", args, { cwd: root, encoding: "utf8", env: {
    ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid", GIT_AUTHOR_DATE: date,
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid", GIT_COMMITTER_DATE: date
  } })
  if (made.status !== 0) throw new Error(`git ${args[0]} failed: ${made.stderr}`)
  return made.stdout.trim()
}

/** Writes one repository to `root`, which must not exist, and returns its last commit. */
export const create = (root, { commits = 12, files }) => {
  mkdirSync(root, { recursive: false })
  git(root, ["init", "-q", "-b", "main"])
  for (let index = 0; index < commits; index++) {
    // Odd commits change source the tests read; even ones change prose only.
    const edit = index % 2 === 0
      ? { "NOTES.txt": `note ${index}\n` }
      : { "src/add.ts": `${base["src/add.ts"]}export const revision = ${index}\n` }
    for (const [path, text] of Object.entries(index === 0 ? { ...base, ...files, ...edit } : edit)) {
      if (text === undefined) continue
      mkdirSync(dirname(join(root, path)), { recursive: true })
      writeFileSync(join(root, path), text)
    }
    git(root, ["add", "-A"])
    git(root, ["commit", "-q", "-m", `change ${index}`], `2026-01-${String(index + 1).padStart(2, "0")}T00:00:00Z`)
  }
  return git(root, ["rev-parse", "HEAD"])
}
