import * as NodeServices from "@effect/platform-node/NodeServices"
import * as Effect from "effect/Effect"
import { expect, it } from "vitest"
import { files } from "../../src/generate/index.vibe"
import { readHere } from "../../src/inventory/index.vibe"
import { run } from "../../src/replay/index.vibe"
import { commit, git, remove, temporary } from "../cli/repo.ts"
import { parts } from "./TestParts.vibe"

it("refuses a selected variant on another system even when its prerequisite can run here", async ({ onTestFinished }) => {
  const root = temporary("variant")
  onTestFinished(() => remove(root))
  const [here, elsewhere, system] = process.platform === "darwin"
    ? ["macos-latest", "ubuntu-latest", "Linux"]
    : ["ubuntu-latest", "macos-latest", "macOS"]
  git(root, "init", "--quiet", "--initial-branch=main")
  commit(root, "matrix", {
    ".github/workflows/ci.yml": `
on: push
jobs:
  prepare:
    runs-on: ${here}
    steps:
      - run: echo ready
  test:
    needs: prepare
    runs-on: \${{ matrix.os }}
    strategy:
      matrix:
        os: [${here}, ${elsewhere}]
    steps:
      - run: echo tested
`
  })
  const result = await Effect.runPromise(
    run(
      { root, commits: 1, modes: ["normal"], only: ["ci.yml:test"], variant: { os: elsewhere } },
      { ...parts("none"), read: readHere, files }
    ).pipe(Effect.provide(NodeServices.layer), Effect.flip)
  )
  expect(result.code).toBe("unsupported")
  expect(result.message).toContain("no CI step that runs on a change has a target on this machine")
  expect(result.message).toContain(`ci.yml:test  runs only on ${system}`)
  expect(result.message).not.toContain("ci.yml:prepare")
})
