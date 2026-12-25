import {
  BuildAndCheckTypeScriptPackage,
  ImportRules,
  ReviewDocsAgainstCode,
  ReviewJsdocAgainstCode,
  ReviewTagsMigrationsAndKeys,
  WorkspaceSources
} from "@smthrs/repo-targets"
/**
 * Standard package targets.
 *
 * `cwd` anchors every emitted tool run in this package directory.
 */
import { Smithers } from "@smthrs/targets"
import * as Input from "@smthrs/targets/Input"

const cwd = "packages/smithers/flows/engine-store"
const workspaceSources = WorkspaceSources({ cwd })

// MatrixEnvironment loads this declaration and its build libraries in a
// child process. Only the matrix needs their additional source groups.
const probeSources = {
  "sources-packages-repo-targets": Smithers.Filegroup({ cwd: "packages/repo-targets", srcs: [Input.glob("src/**")] }),
  ...Object.fromEntries(
    Object.entries(WorkspaceSources({ cwd: "packages/repo-targets" })).filter(([name]) =>
      name !== "sources-packages-smithers-flows-engine-store" && !(name in workspaceSources)
    )
  )
}

// Declared env appears in plans, so an external connection must carry no
// password or libpq credential/config-file indirection. The stock matrix's
// private disposable-server password stays inside its existing runner.
const postgresEnvironment: Record<string, string> = {}
const postgresUrls = {
  SMITHERS_TEST_PG_URL: process.env["SMITHERS_TEST_PG_URL"],
  SMITHERS_TEST_COMPOSE_PG_URL: process.env["SMITHERS_TEST_COMPOSE_PG_URL"],
  SMITHERS_TEST_PGBOUNCER_URL: process.env["SMITHERS_TEST_PGBOUNCER_URL"]
}
for (const [name, postgresUrl] of Object.entries(postgresUrls)) {
  if (postgresUrl === undefined) continue
  let usable = false
  try {
    const url = new URL(postgresUrl)
    const query = Array.from(url.searchParams)
    usable = postgresUrl.length <= 4096 && !/[\u0000-\u0020\u007f]/.test(postgresUrl) &&
      (url.protocol === "postgres:" || url.protocol === "postgresql:") && url.hostname !== "" &&
      url.password === "" && url.hash === "" &&
      new Set(query.map(([name]) => name)).size === query.length &&
      query.every(([name, value]) =>
        name === "sslmode" ?
          ["disable", "allow", "prefer", "require", "verify-ca", "verify-full"].includes(value) :
          name === "connect_timeout" && /^[1-9][0-9]?$/.test(value)
      )
  } catch { /* Refuse unusable configuration without echoing the URL. */ }
  if (!usable) throw new Error(`${name} requires a credential-free PostgreSQL URL`)
  postgresEnvironment[name] = postgresUrl
}

const { bench, check, circular, docs, docsFiles, fmt, lib, lint, test } = BuildAndCheckTypeScriptPackage({
  testProgram: Smithers.file("//packages/smithers/flows/database/scripts/test-matrix.mjs"),
  // Docs scans scripts, Artifacts loads both module formats, and
  // MatrixEnvironment imports this declaration inside the confined runner.
  testDeps: Object.values(probeSources),
  testData: [
    "test/fixtures/**/*.{mjs,cjs}",
    "scripts/**/*.{ts,mjs}",
    "PACKAGE.ts",
    "README.md",
    "docs/**/*.md",
    // CoveragePragmas uses the real lint rules. Artifacts invokes the shared build.
    "eslint.config.js",
    Smithers.file("//eslint.invariants.js"),
    Smithers.file("//eslint.jsdoc.js"),
    Smithers.file("//packages/repo-targets/scripts/build-library.mjs"),
    Smithers.file("//packages/repo-targets/scripts/private-effect-adapters.mjs"),
    // Docs checks these exact citations outside the package.
    Smithers.file("//packages/smithers/flows/artifacts/docs/api.md"),
    Smithers.file("//packages/smithers/flows/database/docs/decisions/0001-run-writer-locks.md"),
    Smithers.file("//packages/smithers/flows/engine/docs/api.md"),
    Smithers.file("//packages/smithers/flows/engine/docs/concepts/trampoline-rounds.md"),
    Smithers.file("//packages/smithers/flows/flow/docs/concepts/flows-and-actions.md"),
    Smithers.file("//packages/smithers/flows/journal/docs/README.md"),
    Smithers.file("//packages/smithers/flows/journal/docs/api.md"),
    Smithers.file("//packages/smithers/flows/plan/docs/api.md"),
    Smithers.file("//packages/smithers/flows/plan/docs/concepts/step-keys.md"),
    Smithers.file("//packages/smithers/flows/sandbox/docs/api.md"),
    Smithers.file("//packages/smithers/flows/step-cache/docs/api.md"),
    Smithers.file("//packages/smithers/flows/time-travel/docs/README.md"),
    Smithers.file("//packages/smithers/flows/time-travel/docs/concepts/frames-and-lineage.md"),
    Smithers.file("//packages/repo-targets/contracts/check-test-pins.mjs"),
    Smithers.file("//packages/repo-targets/scripts/workspace-packages.mjs"),
    Smithers.pnpmWorkspace("//pnpm-workspace.yaml")
  ],
  // The matrix reads the lib dependency. Neither backend may overwrite its output.
  testEnv: { SMITHERS_TEST_BAIL: "0", SMITHERS_TEST_BUILT_PACKAGE: "engine-store", ...postgresEnvironment },
  // One process runs the SQLite and PostgreSQL suites in sequence, then
  // merges coverage. The single-suite deadline can cut off PostgreSQL.
  testTimeoutMs: 2_400_000,
  reads: Object.values(workspaceSources),
  // Examples are type-checked, linted and run by test/examples.test.ts.
  sources: Input.glob("{src,examples}/**/*.{ts,vibe}"),
  examples: [{
    page: Input.file("docs/quickstart.md"),
    example: Input.file("examples/vibe/quickstart.vibe"),
    test: Input.file("test/quickstart.test.vibe")
  }],
  cwd
})

/**
 * Tests run our own modules as they ship: a fault comes from an injected
 * Effect service, never from replacing a module.
 *
 * @since 1.0.0
 * @category lint
 */
const importRules = ImportRules({
  cwd: "packages/smithers/flows/engine-store",
  rules: [{
    kind: "forbidCalls",
    files: ["test/**"],
    callees: ["vi.mock", "vi.doMock"],
    because: "No mocks: unhappy paths inject a faulty Effect service, never a replaced module."
  }]
})

/**
 * The operator's backup, verify, and restore entry point, driven the way an
 * operator drives it: spawned `node scripts/flows-backup.mjs` invocations
 * against a real migrated store. The script wraps `DisasterRecovery`, so it
 * lives beside the module it exercises.
 *
 * @since 0.1.0
 * @category test
 */
const disasterRecovery = Smithers.NodeTest({
  runner: Smithers.testRunner([Smithers.file("//packages/smithers/flows/engine-store/scripts/flows-backup.test.mjs")]),
  srcs: [
    Smithers.glob("//packages/smithers/flows/engine-store/scripts/flows-backup*.mjs"),
    Smithers.glob("//packages/smithers/flows/engine-store/src/**/*.{ts,vibe}")
  ],
  cwd: "packages/smithers/flows/engine-store"
})

/**
 * The durable-identity review: identity strings, migrations, persisted
 * schemas, and durable keys, read out of this package's own changed sources.
 *
 * @since 0.1.0
 * @category lint
 */
const reviewTagsMigrationsAndKeys = ReviewTagsMigrationsAndKeys({ cwd: "packages/smithers/flows/engine-store" })

/**
 * Changed public APIs against the package prose. The default context reads
 * only `docs/*.md`; the concept and guide pages document the same stores,
 * layers, and error codes, so the review reads all of them.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewDocsAgainstCode = ReviewDocsAgainstCode({
  cwd: "packages/smithers/flows/engine-store",
  context: [
    Smithers.file("README.md"),
    Smithers.glob("docs/**/*.md"),
    Smithers.file("//apps/site/src/content/docs/docs/reference/api/engine-store.mdx")
  ]
})

/**
 * Changed exports against their own JSDoc.
 *
 * @since 1.0.0
 * @category lint
 */
const reviewJsdocAgainstCode = ReviewJsdocAgainstCode({ cwd: "packages/smithers/flows/engine-store" })

/**
 * The security review: `security` reviews this package's changed files against
 * `origin/main`, and `securityAudit` audits every reviewed file.
 *
 * @since 1.0.0
 * @category lint
 */
const securityReview = Smithers.SecurityReview({
  cwd: "packages/smithers/flows/engine-store",
  include: ["src/**", "scripts/**"],
  checks: [
    {
      id: "copy-back-confinement",
      title: "Sandbox copy-back writes only inside the pinned workspace root",
      threat:
        "A step body or its agent writes or replaces host files outside the workspace, or the engine database, on the operator's machine.",
      lookFor: [
        "normalizePath accepting a path with '..', an absolute path outside root, a backslash or NUL spelling that later resolves outside root.",
        "A copy-back, preflight, apply, or rollback call that uses `fs` instead of the `confined` host and so follows a symlink or hard link.",
        "reservedAt comparing `.flows` and `.smithers-workspace-lock` case-sensitively, so `.FLOWS/...` reaches the engine state on a case-insensitive filesystem.",
        "The lease heartbeat's path-based `utimes` being reachable before the confined read proved the lock holds this call's token."
      ],
      paths: ["src/WorkspaceSandbox.ts", "src/StepSandbox.ts", "src/internal/SandboxedExecution.ts"]
    },
    {
      id: "hermetic-read-enforcement",
      title: "A hermetic step reads only its declared read set",
      threat:
        "A step body reads undeclared workspace files, secrets included, and still records a cacheable, verified result.",
      lookFor: [
        "An undeclared-read violation that yields Materialized instead of UndeclaredRead or Invalidated.",
        "A sandbox read path that serves host bytes for a path the seeded transaction did not declare.",
        "Glob coverage in the write-set matcher treating `*` as crossing `/` or `**` as matching outside its prefix."
      ],
      paths: [
        "src/WorkspaceSandbox.ts",
        "src/StepSandbox.ts",
        "src/StepBoundary.ts",
        "src/internal/SandboxedExecution.ts",
        "src/internal/FileBoundarySnapshot.ts"
      ]
    },
    {
      id: "cache-poisoning",
      title: "Cache hits replay only results whose read set and artifacts verify",
      threat:
        "A writer to the shared cache or artifact tier makes another machine's run replay forged outputs or file changes.",
      lookFor: [
        "A replayed cache entry admitted without readSetVerified or with a quarantined boundary.",
        "Artifact bytes fetched from the remote tier and materialized without re-hashing against the referenced digest.",
        "CacheSync or ArtifactSync publishing an entry before every referenced blob is durable in the shared tier."
      ],
      paths: [
        "src/internal/CacheAdmission.ts",
        "src/internal/CachePublication.ts",
        "src/internal/CacheOutputPolicy.ts",
        "src/CacheSync.ts",
        "src/ArtifactSync.ts",
        "src/internal/ActionPersistence.ts"
      ]
    },
    {
      id: "backup-restore-integrity",
      title: "Backup, verify, and restore trust only digests and fixed file names",
      threat:
        "Whoever controls a backup directory makes restore write outside the target directory or load a tampered database into production.",
      lookFor: [
        "A manifest field other than the literal database file name or a Sha256 digest reaching a filesystem path.",
        "Restore writing a blob or database file whose bytes were not re-hashed against the manifest first.",
        "`VACUUM INTO` receiving an unparameterized or operator-unchecked path.",
        "A failed backup's cleanup removing entries outside the backup directory it created."
      ],
      paths: ["src/DisasterRecovery.ts", "scripts/flows-backup.mjs"]
    },
    {
      id: "owner-fencing",
      title: "Every durable claim and settlement is fenced by the current owner",
      threat:
        "A stale or rival engine process overwrites another owner's run state, settling or cancelling runs it no longer holds.",
      lookFor: [
        "An UPDATE or DELETE on flows_attempts or flows_runs claim columns without owner_host_id and owner_nonce predicates.",
        "An OwnerId nonce drawn from a non-cryptographic or predictable source.",
        "Restore fencing that leaves any pre-backup claim or running run unsuspended."
      ],
      paths: [
        "src/DurableEngineState.ts",
        "src/OwnerIdentity.ts",
        "src/internal/RunDriver.ts",
        "src/internal/AttemptLifecycle.ts",
        "src/internal/RunCoordinator.ts",
        "src/DisasterRecovery.ts"
      ]
    },
    {
      id: "sql-construction",
      title: "Store SQL binds every value and builds identifiers only from constants",
      threat: "A flow author or caller-supplied filter injects SQL into the operator's engine database.",
      lookFor: [
        "`sql.unsafe` or `sql.literal` interpolating anything other than compile-time constants or dialect choices.",
        "A listing, selection, or retention filter that splices a caller string into ORDER BY, a column name, or a LIKE pattern without escaping."
      ],
      paths: [
        "src/migrations/**",
        "src/internal/EngineStateSchema.ts",
        "src/internal/RunListing.ts",
        "src/Selection.ts",
        "src/SelectionStore.ts",
        "src/internal/RetentionOps.ts",
        "src/PlanInputStore.ts",
        "src/PlanMergeStore.ts"
      ]
    },
    {
      id: "durable-row-decoding",
      title: "Durable rows decode fail-closed and bounded",
      threat:
        "A corrupted or attacker-written store row crashes the engine, exhausts memory, or is misread as a successful exit.",
      lookFor: [
        "A JSON column decoded without a Schema, or a decode failure mapped to a default value instead of a typed error.",
        "An unbounded recursive walk or read of a checkpoint, envelope, or output column with no size cap.",
        "ExitEncoding decoding an unknown tag as success."
      ],
      paths: [
        "src/internal/ArtifactRoots.ts",
        "src/internal/ExitEncoding.ts",
        "src/internal/ResultEnvelope.ts",
        "src/internal/JournalRecords.ts",
        "src/internal/CopiedRecord.ts",
        "src/internal/ExecutionSnapshotRead.ts"
      ]
    },
    {
      id: "gc-retention-safety",
      title: "Artifact GC and retention delete only unreferenced data",
      threat:
        "A retention or GC sweep deletes blobs or rows a live run or cache entry still references, destroying another user's results.",
      lookFor: [
        "A sweep that deletes a blob without a fence against concurrent new references.",
        "A root enumeration that skips a table or checkpoint column holding digests.",
        "Retention deleting a run that is still running, parked, or referenced by a child run."
      ],
      paths: ["src/ArtifactGc.ts", "src/Retention.ts", "src/internal/RetentionOps.ts", "src/internal/ArtifactRoots.ts"]
    },
    {
      id: "wait-token-exposure",
      title: "Waiting resume tokens and requests leave read surfaces only as digests or redacted values",
      threat:
        "A viewer of run listings, facts, snapshots, or events obtains another run's resume token and resumes or answers its approval wait.",
      lookFor: [
        "A read model, fact, snapshot, or event that returns flows_runs waiting_token verbatim instead of a Sha256 digest.",
        "A waiting request copied into an observation without Redaction.redact.",
        "A resume path that accepts a token without matching it to the run id and current wait."
      ],
      paths: [
        "src/ExecutionFacts.ts",
        "src/ExecutionSnapshot.ts",
        "src/internal/ExecutionSnapshotRead.ts",
        "src/DurableEngineState.ts",
        "src/RunCatalogRead.ts",
        "src/RunChangeFeed.ts",
        "src/internal/TypedEvents.ts",
        "src/EngineStore.ts"
      ]
    },
    {
      id: "engine-jj-authority",
      title: "Engine-private Jj authority never reaches action bodies",
      threat:
        "A flow's action body gains the engine's snapshot and restore repository authority and rewrites the user's repository.",
      lookFor: [
        "EngineJj provided into an Effect that runs user action code.",
        "HostReflection or a test store helper in src exposing host services to action context."
      ],
      paths: [
        "src/internal/EngineJj.ts",
        "src/internal/HostReflection.ts",
        "src/internal/RunDriver.ts",
        "src/test/TestStores.ts"
      ]
    }
  ]
})

export const Package = Smithers.Package({
  targets: {
    bench,
    check,
    circular,
    disasterRecovery,
    docs,
    docsFiles,
    reviewDocsAgainstCode,
    reviewJsdocAgainstCode,
    reviewTagsMigrationsAndKeys,
    fmt,
    importRules,
    lib,
    lint,
    test,
    ...securityReview,
    ...workspaceSources,
    ...probeSources
  }
})
