import { mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { expect, it } from "vitest"
import { bin, changed, commit, git, remove, snapshot, spawn, temporary } from "../test/cli/repo.ts"

it("recognizes exact workspace Node pins before setup without trusting stale or linked files", async () => {
  const root = temporary("node-pins")
  try {
    git(root, "init", "--quiet", "--initial-branch=main")
    const job = (file: string, prior = false) => ({
      "runs-on": "ubuntu-latest",
      steps: [
        { uses: "actions/checkout@v4" },
        { uses: "pnpm/action-setup@v6", with: { version: "10.18.2" } },
        ...(prior ? [{ run: "echo 20 > .nvmrc" }] : []),
        { uses: "actions/setup-node@v7", with: { "node-version-file": file, "package-manager-cache": false } },
        { run: "pnpm test" }
      ]
    })
    symlinkSync("app", join(root, "linked"), "dir")
    mkdirSync(join(root, "file"))
    symlinkSync("../.nvmrc", join(root, "file/.nvmrc"))
    commit(root, "workspace with distinct pins", {
      ".nvmrc": "26.13.0\n",
      "app/.nvmrc": "24.21.0\n",
      "other/.nvmrc": "lts/*\n",
      ".github/workflows/checks.yml": JSON.stringify({
        on: "pull_request",
        jobs: {
          root: job(".nvmrc"),
          app: job("app/.nvmrc"),
          again: job("./app/.nvmrc"),
          linked: job("linked/.nvmrc"),
          file: job("file/.nvmrc"),
          floating: job("other/.nvmrc"),
          absent: job("missing/.nvmrc"),
          stale: job("app/.nvmrc", true)
        }
      })
    })
    const before = snapshot(root)
    const start = performance.now()
    const result = await spawn(bin, ["inventory", "--json"], root)
    expect(performance.now() - start).toBeLessThan(15_000)
    expect(result.code, result.stderr).toBe(0)
    const inventory = JSON.parse(result.stdout)
    expect(inventory.staticExclusions.map((entry: { job: string }) => entry.job)).toEqual(
      ["linked", "file", "floating", "absent", "stale"].map((id) => "checks.yml:" + id)
    )
    expect(
      ["root", "app", "again"].map((id) =>
        inventory.toolchains.find((tool: { name: string; job: string }) =>
          tool.name === "node" && tool.job === "checks.yml:" + id
        )?.version
      )
    ).toEqual(["26.13.0", "24.21.0", "24.21.0"])
    expect(changed(before, snapshot(root))).toEqual([])
  } finally {
    remove(root)
  }
}, 25_000)
