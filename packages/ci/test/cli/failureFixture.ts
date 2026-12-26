import { rmSync } from "node:fs"
import { afterAll } from "vitest"
import { commit, git, temporary } from "../native/repo.ts"

// These fixtures fail by construction. Check the first failure in both modes
// without replaying it to detect flakiness. The middle-step case in failedMiddle.test.ts keeps
// the default, and test/replay/Reruns.test.ts covers the retry policy.
export const deterministic = ["--no-apply-check", "--reruns", "0"] as const

/** A runner of this host's own system: smithers-ci replays a Linux job on Linux and a macOS job on a Mac. */
export const runner = process.platform === "darwin" ? "macos-latest" : "ubuntu-latest"

export const workflow = (...commands: ReadonlyArray<string>): string =>
  [
    "on: push",
    "jobs:",
    ...commands.flatMap((command, index) => [
      `  job${index}:`,
      `    runs-on: ${runner}`,
      "    steps:",
      `      - run: ${command}`
    ]),
    ""
  ].join("\n")

// Each suite owns its checkouts and removes them after its last concurrent case.
export const failureRepositories = () => {
  const made: Array<string> = []
  afterAll(() => {
    for (const root of made) rmSync(root, { recursive: true, force: true })
  })

  /** A repository whose commits each hold the given files, oldest first. */
  return (...commits: ReadonlyArray<Readonly<Record<string, string>>>): string => {
    const root = temporary("failed-steps")
    made.push(root)
    git(root, "init", "--quiet", "--initial-branch=main")
    commits.forEach((files, index) => commit(root, `commit ${index}`, files))
    return root
  }
}
