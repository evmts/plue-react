/**
 * The Actions adapter for an existing, trusted Smithers workspace.
 * @since 1.0.0
 */

import { bubblewrapScript, selfHostedCheck, workflowRelease } from "../generate/Render.ts"

const install = `      - uses: actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6
        with:
          node-version: "26"
          package-manager-cache: false
      - name: Install Smithers outside the checkout
        working-directory: \${{ runner.temp }}
        run: npm install --ignore-scripts --no-audit --no-fund --prefix "$RUNNER_TEMP/tools" smithers-ci@${workflowRelease}
`

const cli = "\"$RUNNER_TEMP/tools/node_modules/.bin/smithers-ci\""
const trusted =
  "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository"

// Run start alongside verification. The finish job waits for both, even on a
// verification failure. No writer checks out code or restores project caches.
const writer = (phase: "start" | "finish") =>
  `  ${phase}:
    name: ${phase === "start" ? "Start report" : "Publish results"}
${phase === "finish" ? "    needs: [start, verify]\n" : ""}    if: ${phase === "finish" ? "always() && " : ""}${trusted}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    continue-on-error: true
    permissions:
      pull-requests: write
      checks: write
    steps:
${install}      - name: Update GitHub
        env:
          SMITHERS_PR_TOKEN: \${{ github.token }}
          SMITHERS_CI_CHECKS: "true"
          SMITHERS_CI_HEAD_SHA: \${{ github.event.pull_request.head.sha }}
${
    phase === "finish" ?
      `          SMITHERS_CI_RESULT: \${{ needs.verify.result }}
          SMITHERS_CI_RECEIPT: \${{ needs.verify.outputs.receipt }}
` :
      ""
  }        run: '${cli} github ${phase}'
`

type Manager = "pnpm" | "npm" | "bun" | "yarn" | "nub"

const corepack = `      - name: Prepare package manager
        working-directory: \${{ runner.temp }}
        run: |
          npm install --ignore-scripts --no-audit --no-fund --prefix "$RUNNER_TEMP/manager" corepack@0.37.0
          bin="$RUNNER_TEMP/manager/node_modules/.bin"
          "$bin/corepack" enable --install-directory "$bin"
          echo "$bin" >> "$GITHUB_PATH"
`

const dependencies: Record<Manager, string> = {
  pnpm: `${corepack}      - run: |
          if test -f pnpm-lock.yaml; then pnpm install --frozen-lockfile; else pnpm install --lockfile=false; fi
`,
  npm: `      - run: |
          if test -f package-lock.json || test -f npm-shrinkwrap.json; then npm ci; else npm install --no-package-lock; fi
`,
  yarn: `${corepack}      - run: |
          version=$(yarn --version)
          if [[ "$version" == 1.* ]]; then
            if test -f yarn.lock; then yarn install --frozen-lockfile; else yarn install --no-lockfile; fi
          elif test -f yarn.lock; then
            yarn install --immutable
          else
            YARN_ENABLE_IMMUTABLE_INSTALLS=false yarn install
          fi
`,
  bun: `      - uses: oven-sh/setup-bun@0c5077e51419868618aeaa5fe8019c62421857d6
      - run: |
          if test -f bun.lock || test -f bun.lockb; then bun install --frozen-lockfile; else bun install --no-save; fi
`,
  nub: `      - uses: nubjs/setup-nub@47e5e7393d50f4e9544ddaf756aa277972afba2d
      - run: |
          if test -f nub.lock || test -f pnpm-lock.yaml || test -f package-lock.json || test -f bun.lock; then nub install --frozen-lockfile; else nub install; fi
`
}

/** Generate the opt-in workflow. Only verify runs project code. Its job
 * result stays authoritative regardless of GitHub reporting permissions.
 * @category commands
 * @since 1.0.0
 * @throws {never}
 */
export function trustedWorkflow(manager?: Manager): string {
  return `name: Smithers CI
on:
  pull_request:
  push:
  workflow_dispatch:
permissions:
  contents: read
concurrency:
  group: smithers-ci-\${{ github.ref }}
  cancel-in-progress: false
jobs:
${writer("start")}  verify:
    name: Verify
    if: github.event_name != 'push' || (github.ref_type == 'branch' && github.ref_name == github.event.repository.default_branch)
    runs-on: ubuntu-latest
    outputs:
      receipt: \${{ steps.check.outputs.smithers_receipt }}
    steps:
${install}      - name: Prepare Linux isolation
        if: runner.environment == 'github-hosted'
        shell: bash
        run: |
          ${bubblewrapScript.trimEnd().replaceAll("\n", "\n          ")}
      - name: Check Linux isolation on a self-hosted runner
        if: runner.environment != 'github-hosted'
        shell: bash
        run: |
          ${selfHostedCheck("verification requires Linux isolation").trimEnd().replaceAll("\n", "\n          ")}
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6
        with:
          persist-credentials: false
          fetch-depth: 0
          ref: \${{ github.event.pull_request.head.sha }}
${manager ? dependencies[manager] : ""}      - name: Check affected targets
        id: check
        env:
          SMITHERS_CI_EXPORT: "true"
          SMITHERS_CI_BASE_SHA: \${{ github.event.pull_request.base.sha }}
          SMITHERS_CI_HEAD_SHA: \${{ github.event.pull_request.head.sha }}
        run: |
          cli=${cli}
          local_cli=node_modules/.bin/smithers-ci
          if test -x "$local_cli" && test "$(node -p 'require("smithers-ci/package.json").version')" = "${workflowRelease}"; then
            cli="$local_cli"
          fi
          args=()
          if [[ "$GITHUB_EVENT_NAME" == pull_request ]]; then
            test "$(git rev-parse HEAD)" = "$SMITHERS_CI_HEAD_SHA"
            args+=(--base "$SMITHERS_CI_BASE_SHA")
          fi
          "$cli" check --fast "\${args[@]}"
${writer("finish")}`
}
