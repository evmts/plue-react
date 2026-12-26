import {
  BuildAndCheckTypeScriptPackage,
  ImportRules,
  ReviewDocsAgainstCode,
  ReviewJsdocAgainstCode,
  WorkspaceSources
} from "@smthrs/repo-targets"
/**
 * Standard package targets.
 *
 * `cwd` anchors every emitted tool run in this package directory.
 */
import { Smithers } from "@smthrs/targets"
import * as Input from "@smthrs/targets/Input"

const cwd = "packages/smithers/migrate"
const workspaceSources = WorkspaceSources({ cwd })

// CurrentUi links the checkout into its temporary project. Bun resolves
// the status export through both style packages outside the fixture.
const uiSources = {
  "ui-css": Smithers.Filegroup({
    cwd: "packages/smithers/ui/ui-css",
    srcs: [Smithers.file("package.json"), Smithers.glob("src/**/*.ts")]
  }),
  "ui-styleguide": Smithers.Filegroup({
    cwd: "packages/smithers/ui/ui-styleguide",
    srcs: [Smithers.file("package.json"), Smithers.glob("src/**/*.ts")]
  })
}

// The facade generator formats its output in a child process. Prepare the
// checksum-pinned plugins before the suite starts with an empty home.
const formatterEnv = { DPRINT_CACHE_DIR: "{smthrs:cache-directory}/tmp/tools/dprint" }
const formatterCache = Smithers.Shell.Build({
  shell: "cd packages/smithers/migrate && node_modules/.bin/dprint output-file-paths > /dev/null",
  env: formatterEnv,
  cache: false,
  sandbox: "none"
})

const { bench, check, circular, docs, docsFiles, fmt, lib, lint, test } = BuildAndCheckTypeScriptPackage({
  buildExtraDirs: ["vendor"],
  // Scanners copy entire legacy projects, including hidden workflow trees.
  // Docs and the facade generator are exercised directly by the suite.
  testTools: [Smithers.Host.bin("git"), Smithers.Host.bin("jj")],
  testDeps: [...Object.values(uiSources), formatterCache],
  testEnv: formatterEnv,
  testData: [
    "package.json",
    "README.md",
    "docs/**/*.md",
    "scripts/generate-facade-exports.mjs",
    "dprint.json",
    "test/fixtures/**",
    Smithers.file("//packages/smithers/ui/package.json"),
    Smithers.file("//packages/smithers/ui/src/status.ts"),
    // Both Dependencies suites import the adapter validator at runtime. The version
    // contract also loads release helpers. The lib output grants access to neither.
    Smithers.file("//.smithers/flows/package.json"),
    Smithers.file("//.smithers/flows/release/build-release.mjs"),
    Smithers.file("//.smithers/flows/release/pack-release.mjs"),
    Smithers.file("//.smithers/flows/release/packed-export-targets.mjs"),
    Smithers.file("//.smithers/flows/release/private-vibe-runtime.mjs"),
    Smithers.file("//.smithers/flows/release/publish-release.mjs"),
    Smithers.file("//.smithers/flows/release/published-packages.mjs"),
    Smithers.file("//.smithers/flows/release/release-native-helpers.mjs"),
    Smithers.file("//packages/repo-targets/contracts/check-single-effect-version.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-root.mjs"),
    Smithers.file("//packages/smithers/build/build-cli/scripts/build-observe.mjs"),
    Smithers.file("//packages/smithers/build/build-cli/src/internal/RecordedCalls.ts")
  ],
  reads: [...Object.values(workspaceSources)],
  sources: Input.glob("{src,examples}/**/*.ts"),
  cwd
})

/**
 * Changed public APIs against the package README, every docs page, and the
 * site API reference page.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewDocsAgainstCode = ReviewDocsAgainstCode({
  cwd: "packages/smithers/migrate",
  context: [
    Smithers.file("README.md"),
    Smithers.glob("docs/**/*.md"),
    Smithers.file("//apps/site/src/content/docs/docs/reference/api/migrate.mdx")
  ]
})

/**
 * Changed exports against their own JSDoc.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewJsdocAgainstCode = ReviewJsdocAgainstCode({ cwd: "packages/smithers/migrate" })

/**
 * The modules `import "@smthrs/migrate"` loads, which must import and run in a
 * browser and a Worker as well as on Node, so none of them imports a host
 * module.
 *
 * @since 1.0.0
 * @category lint
 */
const importRules = ImportRules({
  cwd,
  rules: [
    {
      kind: "forbidHostModules",
      files: [
        "src/index.ts",
        "src/Checks.ts",
        "src/Constructs.ts",
        "src/Detect.ts",
        "src/Inventory.ts",
        "src/Mapping.ts",
        "src/MigrateError.ts",
        "src/PromptHints.ts",
        "src/Report.ts",
        "src/RunState.ts",
        "src/Scan.ts",
        "src/SqliteStore.ts",
        "src/Units.ts",
        "src/ZodSchemaHints.ts",
        "src/flow/Contract.ts",
        "src/flow/Gate.ts",
        "src/flow/Options.ts",
        "src/internal/*.ts"
      ],
      because:
        "sdk.platform-neutral: the root entry receives SQLite, the filesystem, and paths as Effect services (SDK-4)."
    },
    {
      kind: "forbid",
      files: ["src/flow/**/*.ts"],
      modules: ["node:sqlite", "bun:sqlite"],
      because:
        "sdk.platform-neutral: SQLite is reached through the SqliteStore service; SqliteStoreNode is its one engine."
    }
  ]
})

const securityReview = Smithers.SecurityReview({
  cwd: "packages/smithers/migrate",
  include: ["src/**"],
  checks: [
    {
      id: "agent-confinement-rules",
      title: "The rewrite agent's grant rules confine it to the project and away from run state",
      threat:
        "Instructions planted in a migrated 0.x source file steer the rewrite agent into reading run-state databases or writing outside the project root.",
      lookFor: [
        "A `rules` allow pattern built from a root that is not the branded absolute MigrationRoot, or a trailing-slash root that matches nothing.",
        "A run-state path, gateway state file, or custom `--report-dir` that gets no `fs:*` deny rule, or a deny placed where a later allow can override it.",
        "An `envelope()` or `hostLayer` change that grants the agent a flow or capability the grant store does not also check."
      ],
      paths: ["src/flow/Layers.ts", "src/flow/Transform.ts", "src/flow/Options.ts"]
    },
    {
      id: "agent-proc-spawn-grants",
      title: "The agent may spawn only the project's exact verification command lines",
      threat:
        "A prompt-injected rewrite agent runs an arbitrary shell command, or edits package.json or .git hooks so a verification run executes its code with the operator's privileges and environment.",
      lookFor: [
        "A `proc:spawn` allow derived from anything but `verificationCommands`, or a wildcard pattern produced from a command line containing `*` or `?`.",
        "A verification command that starts without the host `ProcessConfinement`, with a profile that opens more than the project, or with the operator's environment instead of `verificationEnvironment`.",
        "Agent write access to `.git/`, `.jj/`, or package manager config that a later host-run jj, git, or install command would execute."
      ],
      paths: [
        "src/flow/Layers.ts",
        "src/flow/Verify.ts",
        "src/flow/Transform.ts",
        "src/Units.ts",
        "src/internal/CliScripts.ts"
      ]
    },
    {
      id: "exec-shell-quoting",
      title: "Commands with untrusted tokens run as argv or are POSIX-quoted, never interpolated into a shell line",
      threat:
        "A project path, unit id, or checkpoint ref containing shell metacharacters runs extra commands with the operator's privileges.",
      lookFor: [
        "An `Exec.run` call without `args`, so `shell: true`, whose command string includes a path, unit name, or change id.",
        "`CommandLine.quote` leaving a token with `'`, `$`, backtick, or newline unquoted.",
        "A git ref or jj revset built from a unit id without the `[^A-Za-z0-9._-]` sanitizer in `gitRef`."
      ],
      paths: [
        "src/flow/internal/Exec.ts",
        "src/internal/CommandLine.ts",
        "src/flow/Checkpoint.ts",
        "src/flow/Verify.ts",
        "src/flow/Contract.ts"
      ]
    },
    {
      id: "checkpoint-path-containment",
      title: "Backup, restore, and removal paths stay inside the project and never follow symlinks",
      threat:
        "A symlink or `..` path in the migrated project makes checkpoint restore or rollback overwrite or recursively delete the operator's files outside the project.",
      lookFor: [
        "`restore` or `backup` joining a manifest path to the root without rejecting `..` segments or absolute paths.",
        "A check-then-use gap between `refuseLink` and `fs.remove(..., { recursive: true })` or `fs.writeFile` on the same path.",
        "`privateDirectory` or `writeBackup` creating a component without `O_NOFOLLOW` or the 0700 mode."
      ],
      paths: ["src/flow/Checkpoint.ts", "src/internal/Fs.ts", "src/flow/internal/Pending.ts", "src/flow/Archive.ts"]
    },
    {
      id: "secret-redaction-to-model-and-report",
      title: "Dotenv values and credential-shaped command output never reach the model or report.json",
      threat:
        "A migration sends the operator's API keys from `.env*` files or verification output to the model provider or commits them in the report.",
      lookFor: [
        "A `.env*` file path the `sourceView` regex misses, such as `.envrc`, `env/.env.local`, or a Windows separator, so its raw text enters the brief.",
        "A command stdout or stderr tail written to the report or returned to the agent without `Redaction.redact`.",
        "Scan or Detect output that copies dotenv values, rather than assignment names, into warnings, hints, or the report.",
        "`rules` in `Layers.ts` granting `fs:*` on the whole root with no `fs:*` deny for `.env*` paths, so the agent's own `read` returns raw dotenv bytes that the Contract prompt only asks it not to open.",
        "A Repair round prompt that embeds verification stdout or stderr before `Redaction.redact` runs on it."
      ],
      paths: [
        "src/flow/Transform.ts",
        "src/flow/Layers.ts",
        "src/flow/Repair.ts",
        "src/flow/Verify.ts",
        "src/Report.ts",
        "src/Detect.ts",
        "src/flow/Contract.ts"
      ]
    },
    {
      id: "scan-walk-bounds",
      title: "The project walk stays in the project and is bounded on hostile trees",
      threat:
        "A migrated repository with symlink loops, links to `~/.ssh`, or deep directories makes the scanner read files outside the project into a prompt or hang the operator's run.",
      lookFor: [
        "A walk in `Fs.ts`, `Scan.ts`, or `Checkpoint.tree` that follows a symlink or reads a linked target's bytes instead of recording `symlink:<target>`.",
        "A recursion with no depth cap or no visited-set on real paths.",
        "A run-state reader in `RunState.ts` that opens a database or file outside the project without the operator's acknowledgement."
      ],
      paths: [
        "src/internal/Fs.ts",
        "src/Scan.ts",
        "src/flow/Checkpoint.ts",
        "src/RunState.ts",
        "src/SqliteStoreNode.ts",
        "src/Inventory.ts"
      ]
    },
    {
      id: "operator-gates",
      title: "Run-state and unsafe-construct gates refuse before any write",
      threat:
        "A migration edits a project with live 0.x runs or untranslatable constructs without the operator passing `--acknowledge-run-state` or `--allow-unsafe`, corrupting their run state.",
      lookFor: [
        "A code path in `MigrateFlow.ts` or `Command.ts` that checkpoints, transforms, or archives before `Gate` returns clear.",
        "A lock in `Lock.ts` released on a token mismatch, or a stale lock taken over while its holder is alive.",
        "A missing `pending-unit.json` check letting a second run overwrite backups still needed for recovery."
      ],
      paths: [
        "src/flow/Gate.ts",
        "src/flow/MigrateFlow.ts",
        "src/flow/Command.ts",
        "src/flow/Lock.ts",
        "src/SqliteStoreNode.ts",
        "src/flow/internal/Pending.ts"
      ]
    }
  ]
})

export const Package = Smithers.Package({
  targets: {
    bench,
    check,
    circular,
    docs,
    docsFiles,
    fmt,
    importRules,
    lib,
    lint,
    reviewDocsAgainstCode,
    reviewJsdocAgainstCode,
    test,
    ...uiSources,
    ...securityReview,
    ...workspaceSources
  }
})
