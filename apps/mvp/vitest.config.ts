import { randomUUID } from "node:crypto"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import vibelang from "vibelang-vite"
import { defineConfig } from "vitest/config"

// Unit tests in Node: the browser's framework-free chat layer (src/), ChatApi's handlers (worker/) and the database
// (db/), against the compose Postgres and Electric (`pnpm db:up`). View regressions in tests/ use a DOM environment;
// Playwright covers real browsers. The coverage gate measures logic: every src/**/*.ts but tests and their hosts.
const zembedWasm = "\0mvp-zembed-wasm"
const quickjsWasm = "\0mvp-quickjs-wasm"

export default defineConfig({
  plugins: [
    vibelang({ project: "tsconfig.json" }),
    {
      // Workerd supplies a compiled module for this import. Load the same build when testing its host in Node.
      name: "mvp-workerd-wasm",
      enforce: "pre",
      resolveId(id) {
        if (id === "#zembed.wasm") return zembedWasm
        if (id === "#quickjs.wasm") return quickjsWasm
      },
      load(id) {
        if (id !== quickjsWasm && id !== zembedWasm) return
        const url = JSON.stringify(id === zembedWasm
          ? pathToFileURL(createRequire(import.meta.resolve("@smthrs/harness")).resolve("#zembed.wasm")).href
          : import.meta.resolve("#quickjs.wasm"))
        return `import { readFile } from "node:fs/promises"
export default await WebAssembly.compile(await readFile(new URL(${url})))`
      },
    },
  ],
  test: {
    globalSetup: [
      fileURLToPath(new URL("../../packages/repo-targets/test-utils/test-schemas.ts", import.meta.url)),
      fileURLToPath(new URL("../../packages/repo-targets/test-utils/coverage-teardown.mjs", import.meta.url)),
      fileURLToPath(new URL("../../packages/repo-targets/test-utils/test-process-environment.mjs", import.meta.url)),
      // A fresh Electric replication connection for the run (db/ElectricReplication.ts).
      fileURLToPath(new URL("./db/electricReplication.globalSetup.ts", import.meta.url)),
      fileURLToPath(new URL("./worker/test/sandboxImage.globalSetup.ts", import.meta.url))
    ],
    include: [
      "PACKAGE.test.ts",
      "tests/**/*.test.{ts,vibe}",
      "src/**/*.test.{ts,vibe}",
      // The built-in plugins' tabs (decision 0017, plugins/<id>/src/tab.ts).
      "plugins/**/*.test.{ts,vibe}",
      "worker/**/*.test.{ts,vibe}",
      "db/**/*.test.{ts,vibe}",
      "infra/**/*.test.{ts,vibe}",
      "evals/**/*.test.{ts,vibe}",
      // The e2e media scripts' pure parts (e2e/frames.ts); Playwright runs only e2e/*.spec.ts.
      "e2e/**/*.test.{ts,vibe}",
      // The dev server's HTTPS and HTTP/2 front (dev/https.ts).
      "dev/**/*.test.{ts,vibe}",
      // Dashboards as code (ops/grafana/README.md) against the telemetry contract.
      "ops/**/*.test.{ts,vibe}"
    ],
    environment: "node",
    // Each file owns a four-connection SQL pool and may open flow/handler pools too. Bound file concurrency
    // below the owned fixture's 100-connection capacity, with CPU room for Electric in a shared mini farm slot.
    maxWorkers: 3,
    // A finite budget that survives coverage-instrumented load, so a genuine hang still fails the run.
    testTimeout: 30_000,
    hookTimeout: 30_000,
    coverage: {
      enabled: true,
      // Keep the coverage gate visible even when a behavioral test fails.
      reportOnFailure: true,
      provider: "v8",
      reportsDirectory: join(tmpdir(), `mvp-coverage-${randomUUID()}`),
      include: [
        "ops/database/Connection.ts",
        "ops/database/Policy.ts",
        "ops/database/Probe.ts",
        "src/**/*.{ts,vibe}",
        "plugins/*/src/**/*.ts",
        // Production's hostname and the docs site's routes on it (docs/infrastructure.md#domain).
        "infra/Domain.ts",
        "worker/ExecutionHost.vibe",
        "worker/Executions.vibe",
        "worker/Placement.vibe",
        "worker/DurableObjectFailure.vibe",
        "worker/index.ts",
        "worker/edgeFirstPaint.ts",
        // Injected development-host fault boundaries used by old and new browser builds.
        "worker/DevFaults.vibe",
        "worker/ci/*.{ts,vibe}",
        "worker/flows/**/*.{ts,vibe}",
        // External agents on runners (docs/features/agent-runners.md): their routes, store and Admin writes.
        "worker/runners/*.{ts,vibe}",
        // The metered model endpoint and admin/SetModel (docs/features/model-endpoint.md).
        "worker/Pins.vibe",
        "db/migrations/0054_message_pins.ts",
        // The timeline's summaries, once per message (docs/features/timeline.md#cost).
        "worker/TimelineSummaries.vibe",
        "db/migrations/0066_timeline_summaries.ts",
        "db/migrations/0075_timeline_phases.ts",
        "worker/Actor.vibe",
        "worker/AgentSandbox.vibe",
        "worker/BodyLimits.vibe",
        "worker/ErrorCode.ts",
        "worker/ModelSeats.vibe",
        "worker/ModelRefusal.ts",
        "db/migrations/0059_model_quota_failure.ts",
        "worker/ModelRoles.vibe",
        "worker/ModelTiers.vibe",
        "worker/ModelUsage.vibe",
        "worker/SetModel.vibe",
        "worker/HostedModel.vibe",
        "worker/HostedModelCrypto.ts",
        "db/migrations/0004_model_roles.ts",
        "db/migrations/0057_model_usage_outcome.ts",
        "db/migrations/0058_hosted_model.ts",
        "db/migrations/0055_branch_ref_namespace.ts",
        "worker/ChatMetrics.vibe",
        // Sign-in (docs/features/sign-in.md).
        "worker/GitHubAuth.ts",
        "worker/SessionKeys.vibe",
        "worker/SessionCrypto.vibe",
        "worker/SessionCryptoSync.ts",
        "worker/SessionEnds.vibe",
        "worker/SessionPrior.vibe",
        "worker/SocketChecks.vibe",
        "worker/SshKeyAccess.vibe",
        "worker/RequestRay.vibe",
        "worker/RequestBackground.vibe",
        "worker/SessionSigningKeys.vibe",
        "worker/SessionStore.vibe",
        "worker/RunCredentials.vibe",
        "worker/SignIn.vibe",
        "worker/SignInPlatform.ts",
        "worker/SocketAccess.vibe",
        "worker/SocketRenewal.ts",
        "db/migrations/0005_sign_in.ts",
        // Remote flow starts and request admission (docs/features/remote-flows.md).
        "worker/Body.vibe",
        "worker/WriteAdmission.vibe",
        "worker/WriteAdmissionRequest.ts",
        "worker/WriteAuthority.vibe",
        "worker/Flows.vibe",
        "db/migrations/0006_answer_parts.ts",
        // ChatApi stops answering: the browser's agent answers (docs/features/agent.md).
        "db/migrations/0008_browser_answering.ts",
        "db/migrations/0133_byoa_cutover.ts",
        // Repositories: RepoApi, cloning into Code Storage and its spend (docs/features/repo.md).
        "worker/RepoApi.vibe",
        "worker/MirrorRefresh.vibe",
        "worker/RepoConfig.vibe",
        "worker/RepoMetrics.vibe",
        "worker/RepoReads.vibe",
        "worker/Repos.vibe",
        "worker/RepoUpstream.vibe",
        "db/migrations/0007_repositories.ts",
        // A clone attempt's own id (docs/features/repo.md#the-clone).
        "db/migrations/0009_clone_ids.ts",
        // What GitHub says of a repository, the clone in its asker's feed, and the reclaim mark (docs/features/repo.md).
        "worker/RepoAbout.vibe",
        "worker/about/*.{ts,vibe}",
        "db/migrations/0060_repo_about.ts",
        "db/migrations/0098_about_claim_generation.ts",
        "worker/CloneFeed.vibe",
        "db/migrations/0028_clone_progress.ts",
        // Who asked each question, which the answer routes require (docs/features/agent.md#the-answer-routes).
        "worker/Messages.ts",
        // The conversation's messages as a SQLite shard (decision 0170, slice 3). worker/chat/MessagesShardObject.ts, the
        // Alchemy Durable Object declaration, runs only under Alchemy's bundle; its handler is proved through these two.
        "worker/chat/MessagesShard.ts",
        "worker/chat/MessagesShardRoutes.ts",
        // ChatApi's own question and answer writes, sequenced into the shard as well (decision 0170, slice 4c).
        "worker/chat/MessagesShardBridge.ts",
        // What the bridge is told, read from Postgres after the commit (slice 5a).
        "worker/chat/MessagesShardSource.ts",
        // The conversation's history in Postgres, replayed once into its shard (slice 5b).
        "worker/chat/MessagesShardBackfill.vibe",
        "db/migrations/0135_message_note_versions.ts",
        "db/migrations/0011_question_askers.ts",
        // The edge throttle on the open routes (docs/features/chat.md#throttling).
        "worker/Throttle.vibe",
        "worker/waitlist/Waitlist.vibe",
        "worker/ops/ArtifactRoutes.vibe",
        // The conversation's views and web pages (docs/features/web-pages.md).
        "worker/ViewRealm.vibe",
        "worker/Views.vibe",
        "worker/WebPreview.vibe",
        "db/migrations/0010_views.ts",
        // A repository's docs and the docs view (docs/features/docs.md).
        "worker/docs/**/*.{ts,vibe}",
        "worker/profile/{Api,GitHubRead,Metrics,Source,Store}.vibe",
        "worker/home/Api.vibe",
        "db/migrations/0043_docs_views.ts",
        // A repository's view and its issues view in the conversation (docs/features/views.md).
        "db/migrations/0063_app_template_views.ts",
        // Budget reservations (docs/features/model-endpoint.md#budget).
        "db/migrations/0012_model_reservations.ts",
        // A person's own flows (docs/features/flows.md#your-own-flows).
        "worker/PersonalFlows.vibe",
        "db/migrations/0015_flows.ts",
        "db/migrations/0087_flow_draft_receipts.ts",
        // Every stored prompt flow converted to flow source (docs/features/flows.md#your-own-flows).
        "db/migrations/0025_flow_source.ts",
        "db/migrations/0125_flow_source_limits.ts",
        "db/migrations/0061_flow_placement_machine.ts",
        "db/migrations/0124_flow_placement_syntax.ts",
        // Unknown model spend keeps its reservation; reservations expire (docs/features/model-endpoint.md#budget).
        "db/migrations/0017_model_charges.ts",
        // Model spend and its alerts to Admins (docs/features/spend-alerts.md).
        "worker/ModelSpend.vibe",
        "worker/SpendAlerts.vibe",
        "db/migrations/0019_spend_alerts.ts",
        // Where spend alerts go outside the app, and their receipts (docs/features/spend-alerts.md#channels).
        "worker/AlertChannels.vibe",
        "db/migrations/0029_alert_channels.ts",
        // Agent status: the runs routes and table (docs/features/agent-status.md).
        "worker/Runs.vibe",
        "db/migrations/0013_runs.ts",
        // An agent's question to one person and its addressed wait (docs/features/agent-status.md#addressed-waits).
        "worker/Asks.vibe",
        "db/migrations/0117_wait_address.ts",
        // Notifications: the feed's fold, routes and shape, and the run index's scope (docs/features/notifications.md).
        "worker/FeedLocks.vibe",
        "worker/NotificationPolicy.vibe",
        "worker/Notifications.vibe",
        "db/migrations/0020_notifications.ts",
        // The git loop: GitHub's webhook, the writes route, the issues' shapes and the GitHub flows
        // (docs/features/issues.md). The scripted GitHub and the fixtures are test support.
        "worker/github/*.{ts,vibe}",
        "db/migrations/0016_github_issues.ts",
        "db/migrations/0048_github_projection_fences.ts",
        "db/migrations/0049_triage_write_claims.ts",
        "db/migrations/0050_drop_merge_unknown.ts",
        // Roles on repositories other than the deployment's own (decision 0079).
        "db/migrations/0051_github_repo_roles.ts",
        // Issue triage: its settings, decisions and pins (docs/features/issues.md#triage).
        "db/migrations/0018_triage.ts",
        // Repository secrets: the write routes, the flows, the shape and the sandbox egress (docs/features/secrets.md).
        "worker/secrets/*.{ts,vibe}",
        "db/migrations/0021_secrets.ts",
        // A person's own model: the routes, the flows, the shape, opening it and its ledger (docs/features/personal-model.md).
        "worker/personal/*.{ts,vibe}",
        "db/migrations/0056_personal_models.ts",
        "db/migrations/0065_model_tiers.ts",
        // Custom domains: the provider adapters, the flows, the routes and the shape (docs/features/domains.md).
        "worker/domains/*.{ts,vibe}",
        "db/migrations/0046_domains.ts",
        // TODOs and the stack: its one writer, its route and shapes (docs/features/todos.md).
        "worker/stack/*.{ts,vibe}",
        "db/migrations/0022_todos.ts",
        "db/migrations/0035_todo_report_receipts.ts",
        // A TODO's run, watched from the browser (ruling TODO-3, docs/features/runs.md#a-run-on-cloudflare).
        "worker/RemoteRuns.vibe",
        "worker/RunAuthority.vibe",
        // Its transcript object; Alchemy's declaration and WebSocket upgrade are stood in (worker/RunContent.test.ts).
        "worker/RunContent.vibe",
        // The runs on Cloudflare a person may read, for the Runs page (docs/features/runs.md#runs-on-cloudflare).
        "worker/CloudRuns.vibe",
        "db/migrations/0036_todo_run.ts",
        // A repository's runs (docs/features/actions.md).
        "worker/RepoRuns.vibe",
        "db/migrations/0053_repo_runs.ts",
        // The branch workspace: branches, their conversations and terminals (docs/features/branch-workspace.md).
        "worker/BranchRooms.vibe",
        // The sandbox object's native container and terminal socket paths run under Alchemy's Workerd bundle.
        // e2e/branch-workspace.spec.ts drives them, alongside the @smthrs/platform-cloudflare workerd tests.
        "worker/branch/*.{ts,vibe}",
        "db/migrations/0014_branch_workspace.ts",
        "db/migrations/0023_branch_sharing.ts",
        // Resync (docs/features/branch-publish.md#resync).
        "db/migrations/0069_branch_resync.ts",
        // Your conversations (docs/features/conversations.md).
        "db/migrations/0047_conversation_people.ts",
        // The sandbox tools: their calls on a branch's machine (docs/features/sandbox-tools.md).
        "db/migrations/0024_sandbox_calls.ts",
        // Sandbox budgets: the limits, the ledger and a terminal's wait (docs/features/sandbox-budgets.md).
        "db/migrations/0062_sandbox_budgets.ts",
        // Prepaid cloud compute credits and contributor forks (decision 0175).
        "worker/billing/*.{ts,vibe}",
        "db/migrations/0136_compute_billing.ts",
        "db/migrations/0137_repo_forks.ts",
        // Sequence-ordered session role receipts (decision 0122).
        "db/migrations/0072_role_observations.ts",
        // Bug reports: filing one, the Admins' read and the reports' shape (docs/features/bugs.md).
        "worker/bugs/Api.vibe",
        "db/migrations/0064_bug_reports.ts",
        "db/migrations/0067_bug_report_errors.ts",
        // Repository feeds: the collector's writes and answers, a Maintainer's answer and the feeds' shape
        // (docs/features/feeds.md).
        "worker/feeds/*.{ts,vibe}",
        "db/migrations/0073_feeds.ts",
        "db/migrations/0141_uphill_feed_index.ts",
        // Co-editing: the texts people edit together (docs/features/coedit.md).
        "db/migrations/0026_text_updates.ts",
        // What the Electric gateway lets through (docs/infrastructure.md).
        "infra/ElectricAccess.ts",
        // How ChatApi calls the gateway: its service binding (docs/infrastructure.md).
        "infra/ElectricUpstream.ts",
        "infra/ElectricCache.ts",
        // Electric's container kept running between visits (docs/infrastructure.md#electric).
        "infra/ElectricAwake.ts",
        // An overloaded Electric object answered 503, and the gateway's record of each request (docs/infrastructure.md#electric).
        "infra/ElectricRelay.ts",
        // A shape request the server can't decide is refused, never narrowed (docs/features/chat.md).
        "worker/ShapeAccess.vibe",
        "worker/durable/{SocketHost,SocketPumps}.vibe",
        "worker/attach/{Attach,McpRoute}.vibe",
        // The agent evals' cases, checks, judge and report (docs/features/agent-evals.md). evals/session.ts and
        // evals/agent.eval.ts are the program, which `pnpm eval` runs against the real model.
        "evals/cases.ts",
        "evals/checks.ts",
        "evals/todoSteer.ts",
        "evals/judge.ts",
        "evals/report.ts",
        // What the timeline eval judges each phase on, and the bars every fixture must clear.
        "evals/timelineGrades.ts",
        // How a flow's video and GIF are paced, captioned and checked (e2e/gifs.mjs, e2e/check-gifs.mjs).
        "e2e/frames.ts",
        // The e2e run against a deployment: its summary, spend guard and stored session (docs/infrastructure.md#against-a-deployment).
        "e2e/summary.ts",
        "e2e/ship.ts",
        "e2e/spend.ts",
        "e2e/deployment/session.ts",
        "e2e/settings.ts",
        "e2e/manifests.ts",
        // What fails every e2e test unless it declares it, and when a page's shapes are up to date
        // (docs/infrastructure.md#server-and-console-errors).
        "e2e/problems.ts",
        "e2e/cancellations.ts",
        "e2e/browserProfile.ts",
        "e2e/sync.ts",
        "e2e/layout-sync.ts",
        // The dev server over HTTPS and HTTP/2, as production serves the app (docs/infrastructure.md#https-and-http2).
        "dev/https.ts"
      ],
      // src/features/code-intel/language.worker.ts is one too: src/test/languageServer.ts runs the same server in Node.
      exclude: [
        "src/**/*.test.{ts,vibe}",
        "plugins/**/*.test.{ts,vibe}",
        "src/test/**",
        "worker/**/*.test.{ts,vibe}",
        // The worker's first import, which starts its first session read off the worker's global; src/flows/sessionRead.ts
        // is what reads it, tested.
        "src/flows/sessionStart.worker.ts",
        // The first paint's inline script, which hands the browser's objects to src/firstPaint/shell.ts, tested.
        "src/firstPaint/inline.ts",
        "src/firstPaint/browser.ts",
        "src/features/code-intel/language.worker.ts"
      ],
      thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 }
    }
  }
})
