/**
 * Bun workspace setup. Keep the build CLI separate from project overrides
 * (especially TypeScript) and never run installs during discovery.
 * @since 1.0.0
 */

import { applyEdits, modify } from "jsonc-parser"
import { readObject } from "../decompose/Workspace.vibe"
import { isRecord } from "../inventory/Values.vibe"
import { graph } from "./BunTasks.ts"

const version = "1.0.0-rc.26"
const tooling = JSON.stringify(
  {
    private: true,
    dependencies: { "@smthrs/build-cli": version, "@smthrs/targets": version }
  },
  null,
  2
) + "\n"

const scripts = {
  all: ".smithers/node_modules/.bin/smithers-build",
  build: "bun run all build //.smithers:build",
  lint: "bun run all build //.smithers:lint",
  test: "bun run all build //.smithers:test",
  dev: "bun run all build //.smithers:dev"
}

const manifest = (text: string) => {
  const root = readObject(text)
  if (
    !root || !Array.isArray(root.workspaces) || !root.workspaces.length ||
    root.workspaces.some((member) =>
      typeof member !== "string" || !/^[\w.-]+(?:\/[\w.-]+)*(?:\/\*)?$/.test(member) ||
      member.split("/").some((segment) => segment === "." || segment === "..")
    )
  ) {
    throw new Error("Expected a Bun workspace with explicit directories or dir/* members.")
  }
  const current = root.scripts ?? {}
  if (!isRecord(current)) throw new Error("Expected a scripts object.")
  const formattingOptions = { insertSpaces: true, tabSize: 2, eol: text.includes("\r\n") ? "\r\n" : "\n" }
  for (const [name, command] of Object.entries(scripts)) {
    if (current[name] === command) continue
    if (Object.hasOwn(current, name)) throw new Error("Existing scripts." + name + " needs a reviewed migration.")
    text = applyEdits(text, modify(text, ["scripts", name], command, { formattingOptions }))
  }
  return text
}

const workspace = (repository: string) =>
  `import { Smithers as S } from "@smthrs/targets";

const runtime = S.Runtime.Bun({ version: ">=1.4.0" });

export const Workspace = S.Workspace("workspace", {
  repository: ${JSON.stringify(repository)},
  cache: S.Cache({ directory: ".flows" }),
  runtime,
  packageManager: S.PackageManager.BunPackages({ runtime }),
  nodeModules: S.Npm.NodeModules({ packageJson: S.file("//package.json") }),
  host: S.Host({ bins: ["git", "bun", "node", "bash"] }),
  sandboxes: S.Sandboxes({ default: S.Sandbox.None() }),
});
`

const commands = (text: string) => {
  const owner = readObject(text)?.scripts
  const extras = ["check:workspace", "build:web", "test:web", "test:affected"]
  return [
    "# Smithers cheat sheet",
    "",
    "Run from the repository root with Node 24.22.3 and Bun 1.4.5.",
    "",
    "```sh",
    "bun install --frozen-lockfile",
    "bun install --cwd .smithers --frozen-lockfile --ignore-scripts",
    "bun run build",
    "bun run lint",
    "bun run test",
    "bun run dev",
    ...extras.filter((name) => isRecord(owner) && typeof owner[name] === "string").map((name) => "bun run " + name),
    "bun run all build //.smithers:build --plan",
    "bun run all build //.smithers:build --no-cache",
    "```",
    ""
  ].join("\n")
}

const action = `name: Set up Smithers
description: Install the locked Smithers CLI for Bun workspace scripts
runs:
  using: composite
  steps:
    - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020
      with:
        node-version: 24.22.3
    - uses: oven-sh/setup-bun@f4d14e03ff726c06358e5557344e1da148b56cf7
      with:
        bun-version: 1.4.5
    - shell: bash
      run: bun install --cwd .smithers --frozen-lockfile --ignore-scripts
`

const workflow = `name: Smithers
on: [pull_request, merge_group, workflow_dispatch]
permissions:
  contents: read
jobs:
  workspace:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262
        with:
          persist-credentials: false
      - uses: ./.github/actions/setup-smithers
      - run: bun install --frozen-lockfile
      - run: bun run build
      - run: bun run lint
      - run: bun run test
`

/**
 * Plan a native workspace in a trusted Bun project. The caller checks every
 * destination before writing any files. Existing jobs keep their own gates.
 * @category constructors
 * @since 1.0.0
 */
export const bunFiles = (
  files: ReadonlyArray<string>,
  packageJson: string | undefined,
  workspacePath: string | undefined,
  repository: string
) => {
  if (!files.includes("bun.lock") || !files.includes("package.json") || !packageJson) {
    throw new Error("Track package.json and bun.lock before Bun setup.")
  }
  if (workspacePath && workspacePath !== ".smithers/WORKSPACE.ts") throw new Error("Existing workspace found.")
  return [
    { path: ".smithers/WORKSPACE.ts", content: workspace(repository) },
    { path: ".smithers/PACKAGE.ts", content: graph },
    { path: ".smithers/package.json", content: tooling },
    { path: ".smithers/README.md", content: commands(packageJson) },
    { path: ".github/actions/setup-smithers/action.yml", content: action },
    ...(files.some((path) => /^\.github\/workflows\/(?!smithers-ci\.yml$).+\.ya?ml$/.test(path))
      ? []
      : [{ path: ".github/workflows/smithers-ci.yml", content: workflow }]),
    { path: "package.json", content: manifest(packageJson) }
  ]
}
