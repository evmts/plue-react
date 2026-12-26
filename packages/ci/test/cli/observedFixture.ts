import { execFileSync } from "node:child_process"
import { afterAll } from "vitest"
import { commit, git, remove, temporary } from "./repo.ts"

const workflow = [
  "name: CI",
  "on:",
  "  push:",
  "    branches: [main]",
  "  pull_request:",
  "jobs:",
  "  lint:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - run: npm ci",
  "      - run: npm run lint",
  "  test:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - uses: actions/checkout@v4",
  "      - run: npm ci",
  "      - run: npm test",
  ""
].join("\n")

const passing = "require(\"node:assert\").strictEqual(require(\"./value.js\"), \"ok\")\n"

/** A package whose `npm test` runs every test file `node --test` finds in it. */
const packageOf = (name: string): Readonly<Record<string, string>> => ({
  [`packages/${name}/package.json`]: JSON.stringify({
    name: `@fixture/${name}`,
    version: "1.0.0",
    scripts: { test: "node --test" }
  }),
  [`packages/${name}/${name}.test.js`]: passing,
  [`packages/${name}/value.js`]: "module.exports = \"ok\"\n"
})

// Both suites need a fresh npm workspace and independent cleanup.
export const observedFixture = () => {
  const made: Array<string> = []
  afterAll(() => made.forEach(remove))

  const scratch = (name: string): string => {
    const root = temporary(name)
    made.push(root)
    return root
  }

  /** The repository at its first commit: a lint script, two packages with one test each, and docs nothing reads. */
  const repository = (): string => {
    const root = scratch("observed")
    git(root, "init", "--quiet", "--initial-branch=main")
    commit(root, "base", {
      ".github/workflows/ci.yml": workflow,
      ".gitignore": "node_modules\n",
      "docs/readme.md": "# Fixture\n",
      "lint.js": "if (require(\"./package.json\").private !== true) process.exit(1)\n",
      "package.json": JSON.stringify({
        name: "fixture",
        private: true,
        workspaces: ["packages/*"],
        scripts: { lint: "node lint.js", test: "npm run test --workspaces" }
      }),
      ...packageOf("a"),
      ...packageOf("b")
    })
    // The lockfile `npm ci` needs, written by npm itself. The workspace has no package to download.
    execFileSync(
      "npm",
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund", "--offline"],
      {
        cwd: root,
        stdio: "ignore"
      }
    )
    commit(root, "lockfile")
    return root
  }

  return { repository, scratch }
}
