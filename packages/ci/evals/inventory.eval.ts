import { expect, it } from "vitest"
import { bin, changed, commit, git, remove, snapshot, spawn, temporary } from "../test/cli/repo.ts"

// A coding agent has to identify the usable part of CI before installing dependencies.
// The setup, project scripts and workflow commands must never execute during inspection.
it("identifies blocked checks for a person and an agent before setup", async () => {
  const root = temporary("onboarding")
  try {
    git(root, "init", "--quiet", "--initial-branch=main")
    const sentinel = "node -e \"require('node:fs').writeFileSync('unexpected', 'ran')\""
    const test = { "runs-on": "ubuntu-latest", steps: [{ uses: "actions/checkout@v4" }, { run: sentinel }] }
    commit(root, "TypeScript project with a credentialed integration test", {
      "src/index.ts": "export const answer = 42\n",
      "package.json": JSON.stringify({ scripts: { preinstall: sentinel, ci: sentinel } }),
      ".github/workflows/pr.yml": JSON.stringify({
        on: "pull_request",
        jobs: {
          lint: test,
          integration: { ...test, env: { API_KEY: "${{ secrets.BACKEND_KEY }}" } },
          report: { ...test, needs: "integration" },
          gate: { ...test, needs: ["lint", "report"] }
        }
      })
    })
    const before = snapshot(root)
    const environment = { ...process.env, BACKEND_KEY: "do-not-print-this-value" }
    for (const json of [false, true]) {
      const start = performance.now()
      const result = await spawn(bin, json ? ["inventory", "--json"] : ["inventory"], root, environment)
      const elapsed = performance.now() - start
      expect(result.code, result.stderr).toBe(0)
      expect(elapsed, "Cold CLI startup and inventory should finish in 15 seconds").toBeLessThan(15_000)
      expect(result.stdout + result.stderr).not.toContain(environment.BACKEND_KEY)
      expect(changed(before, snapshot(root))).toEqual([])
      if (json) {
        expect(JSON.parse(result.stdout).staticExclusions).toEqual([
          {
            job: "pr.yml:integration",
            reasons: [{ feature: "secret", detail: expect.stringContaining("BACKEND_KEY") }]
          },
          {
            job: "pr.yml:report",
            reasons: [{ feature: "needs", detail: expect.stringContaining("pr.yml:integration") }]
          },
          { job: "pr.yml:gate", reasons: [{ feature: "needs", detail: expect.stringContaining("pr.yml:report") }] }
        ])
      } else {
        expect(result.stdout).toContain("pr.yml:integration receives the secret BACKEND_KEY")
        expect(result.stdout).toContain("pr.yml:report needs pr.yml:integration, which is not replayed")
        expect(result.stdout).toContain("pr.yml:gate needs pr.yml:report, which is not replayed")
        expect(result.stdout).toContain("job pr.yml:lint ")
        expect(result.stdout).not.toContain("pr.yml:lint receives")
      }
    }
  } finally {
    remove(root)
  }
}, 40_000)
