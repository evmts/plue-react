# @smthrs/cli

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

This package declares `effect` as a `^4.1.1` peer dependency.
It bundles the private `@effect/platform-node` adapter pinned to `4.1.1` as a development dependency. `@effect/sql-sqlite-node` and `@effect/sql-pg` are direct
dependencies at `4.1.1`, required by its supported backends and public declarations. Use one compatible version across the application so
all Smithers packages share one Effect runtime. `@smthrs/platform-bun` is an optional peer for Bun hosts.
`electrobun` is an optional peer that only `@smthrs/platform-bun`'s desktop layer loads.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/docs

`@smthrs/cli` installs `smthrs` (with `smithers` as an alias), the only Smithers CLI. It manages repositories, issues, wiki pages, boxes, authentication, target graphs, and durable agent flows. Build, test, lint, review, and query `PACKAGE.ts` targets, then start flows and manage their persisted runs, approvals, memory, and schedules through the same executable.

Flow control, run management, and approvals support `--remote https://host:3000`. Target execution and local operator commands use the selected workspace; history, memory, triggers, credentials, integrations, and evaluations refuse remote access. The package also exports its command tree for Node hosts.

The public parser is **Incur**, with **Zod** argument and option schemas. **Effect** runs the services, streams, cancellation, and durable work underneath; **Clack** supplies interactive prompts. The older Effect CLI tree remains behind compatibility aliases.

## Install

```bash
npm install -g @smthrs/cli@1.0.0-rc.28
```

Run `smthrs config set api_origin https://your-api-host` and `smthrs auth login` once for backend commands. Existing Smithers keyring and origin-bound auth-file logins are reused.

Node 22.19.0 or later is required. The package installs one executable under two names, `smthrs` and its `smithers` alias.

## The shortest real example

With pnpm installed and a provider key configured, initialize a workspace, discover targets, and start a flow:

```sh
smthrs init hello
pnpm exec smthrs targets
pnpm exec smthrs flow plan hello
pnpm exec smthrs flow start hello
pnpm exec smthrs runs list
pnpm exec smthrs runs logs <run-id> --follow
```

[Install the CLI in the workspace](./docs/installation.md#workspace-target-commands) before the `pnpm exec` steps. `init` can use a global CLI. Target commands must use the workspace-local CLI so declarations and the loader resolve the same physical Effect and Smithers packages; matching versions in a separate global installation are insufficient.

`init --vibe` creates `flow.vibe`; TypeScript remains the default. `init` creates workspace and target declarations plus `.smithers/flows/hello/flow.ts`, preserving existing files. `flow plan` compiles without execution; `flow start` plans, approves, and starts the flow. `flow start <flow> --ui`, with a bare flag after the flow name, waits for that one run and displays its progress in the terminal. It works with `--remote` and respects silent output and approval settings. Use `flow execute <payload>` to execute a separately approved plan. Top-level `run <pattern>` executes run-kind targets, while `runs` manages durable flow execution records.

When a run parks, `approvals list` returns its exact approval payload; submit it to `approvals approve`, then use `runs resume <run-id>`. A run parked on a QUESTION is listed the same way, including when a nested execution several `.child()` boundaries down is the one holding it: the entry names the open wait and what it asked. Answer it with `runs signal <run-id> '{"name":"<the question>","payload":...}'`, which the control plane routes to the execution holding the wait. A launch without a configured provider key is refused with the missing variable named.

## Command groups

| Commands                                                               | Purpose                                                                   |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `build`, `test`, `lint`, `docs`, `review`, `ci`, `run`                 | Execute selected target kinds; `--plan` previews execution.               |
| `target <label>`, `//package:target`                                   | Execute an exact target using its declared kind.                          |
| `targets`, `show target`, `show workspace`, `query`, `graph`, `owners` | Discover and inspect declarations, dependencies, and ownership.           |
| `affected`, `watch`, `explain`                                         | Select changed work, rerun on changes, and inspect local cache decisions. |
| `flow list/show/plan/start/execute`                                    | Discover and launch durable workflows.                                    |
| `runs list/show/logs/output/cancel/cancel-all/resume/signal/steer`     | Inspect and operate durable runs.                                         |
| `runs inspect/replay/fork/rewind`                                      | Read historical frames and branch or restore eligible local runs.         |
| `runs why`                                                             | Diagnose why a run rebuilt, what changed, first failure, or why waiting.  |
| `approvals list/approve/deny`                                          | Inspect and resolve human decisions.                                      |
| `memory`, `credentials`, `triggers`, `integrations`, `eval`            | Administer persistent agent state and configured integrations.            |
| `init`, `generate app/flow/package/ci`, `install`, `git-hooks`         | Set up a workspace and run its declared generators.                       |
| `cache status/prune/clear`, `clean`, `info`, `doctor`, `gc`            | Inspect configuration and maintain explicitly selected state.             |
| `serve`                                                                | Host the control gateway.                                                 |

Use `--help` on a command for its arguments, and `--schema` for the machine contract. Canonical commands use Incur formatting (`--json`, `--format jsonl`, and other formats); hidden flat aliases such as `up`, `ps`, and `status` retain their prior output. The Claude mirror protocol is available as `internal claude` and omitted from normal help. See the [command reference](./docs/reference/cli/README.md) for storage, compatibility, and operator details.

### `runs why`

Diagnose why a run rebuilt compared to an explicit baseline:

```bash
smthrs runs why run-3 --base run-2 --json
```

`why-rebuild` requires `--base` because there is no implicit baseline. Output includes `planIdentity` (unchanged/changed/unknown), per-step cache decisions with `cacheSequence`, and an explicit caveat when step keys can be run-specific. See [docs/features/runs-why.md](../../apps/mvp/docs/features/runs-why.md).

## Human and agent output

Smithers detects agent harness markers, CI, and terminal capabilities. Humans get live progress on standard error; agents get concise Incur results and useful next commands, with progress silent by default. Override detection with `--audience human|agent|auto` or `SMITHERS_AUDIENCE`.

`--silent` hides progress, not the result or failures. `--quiet` remains supported where previously defined; use `--silent` across command groups. `--verbose` opts agents into plain progress. `--json` keeps standard output machine-readable while human progress stays on standard error. Agent log pulls return at most 100 events by default, with a next-page command; use `--limit` or `--after` to adjust. Stream explicitly with `smthrs runs logs <run-id> --follow --format jsonl`.

See [output policy](./docs/reference/cli/README.md#human-and-agent-output) and the [verified harness registry](./build/build-cli/docs/reference/agent-detection.md). Detection affects presentation only, never approvals or permissions.

## Public API

The root entry point exports the following namespaces; each is also available from `@smthrs/cli/<Module>`. `Cli.makeCli` builds the unified Incur tree; `Command.cli` is the retained Effect compatibility tree.

| Module                 | Public exports                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Description                                                                                                                                                                  |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Cli`                  | `makeCli`, `DELEGATE_ACT`, `personOnlyCommands`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Builds the unified Incur command tree without acquiring runtime services.                                                                                                    |
| `Agents`               | `serverName`, `Agent`, `agents`, `find`, `launchCommand`, `serverEnvironment`, `Wired`, `addMcp`, `manualInstructions`, `codexConfigString`, `codexEnvironment`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | The agent configurations `mcp add` writes the Smithers MCP server into.                                                                                                      |
| `Application`          | `Config`, `Engine`, `engineMemory`, `layer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Selects the local or authenticated RPC-backed Control layer from transport-neutral configuration.                                                                            |
| `BuildSession`         | `prepare`, `execute`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Runs build commands in a dedicated Node worker with request-scoped credentials and output.                                                                                   |
| `BunControl`           | `layerControl`, `layerRegistry`, `makeBunControl`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Composes the native Control host with Bun adapters, loaded when the layer is built.                                                                                          |
| `Bug`                  | `defaultEndpoint`, `scrubText`, `scrub`, `Report`, `report`, `timeoutMs`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Scrubs and posts a `smthrs bug` report.                                                                                                                                      |
| `ClaudeMirror`         | `contract`, `subscriptionTtlMs`, `subscriptionsPath`, `Subscription`, `readSubscriptions`, `subscribe`, `unsubscribe`, `MirrorNode`, `Frame`, `defaultMaxOutputChars`, `frame`, `terminalStatuses`, `isTerminal`, `Transition`, `notableKinds`, `transition`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | The Claude Code plugin mirror protocol: subscriptions, frames, and status transitions.                                                                                       |
| `CloudSession`         | `AuthStatus`, `Authentication`, `layerAuthentication`, `signedIn`, `repository`, `isAuthenticationRefusal`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The signed-in Smithers Cloud session other hosts read Cloud with.                                                                                                            |
| `CloudSandbox`         | `make`, `Options`, `WorkspaceApi`, `workspaceApi`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Scoped Cloud workspace provider for `Sandbox.layerHost`; fresh SSH grants and deletion on release.                                                                           |
| `RunnerJobs`           | `Request`, `paths`, `make`, `layer`, `CONFIG_VARIABLE`, `layerFromEnvironment`, `admitAll`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | The `AgentJobs` a flow host on a local runner's machine uses; `smthrs runner serve` admits its requests.                                                                     |
| `CliError`             | `UsageError`, `UnsupportedError`, `ResourceLimitError`, `RenderingError`, `FAULTS`, `Fault`, `Refused`, `CliError`, `exitCode`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Typed CLI failures and their stable process exit codes.                                                                                                                      |
| `Command`              | `latestSequence`, `signalKey`, `cli`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | The Effect CLI command tree.                                                                                                                                                 |
| `Detached`             | `admissionVariable`, `defaultTimeoutMs`, `defaultTerminationGraceMs`, `admissionLine`, `announcedRunIds`, `logTail`, `terminate`, `Launched`, `Rejected`, `Options`, `launch`, `discard`, `isLaunched`, `announceAdmission`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Launches `up -d`, and reads the admission line its child prints.                                                                                                             |
| `EstimateFiles`        | `make`, `readAll`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | Local private filesystem persistence for agent estimate records with atomic exclusive claims                                                                                 |
| `Doctor`               | `Level`, `Check`, `Report`, `minimumNode`, `satisfiesNode`, `Options`, `inspect`, `render`, `failed`, `supportedNodeRange`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Registry, database, runtime, and provider readiness as one report.                                                                                                           |
| `Environment`          | `Name`, `names`, `Source`, `ambientWorkingDirectory`, `read`, `readInteger`, `readMilliseconds`, `unsupportedBackendMessage`, `unsupportedBackend`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | The closed `SMITHERS_*` set rc.0 reads.                                                                                                                                      |
| `ExecutionEnvironment` | `Source`, `Profile`, `Options`, `Plan`, `registryPath`, `list`, `get`, `add`, `remove`, `plan`, `run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Persistent local, SSH, and Cloud execution locations shared by CLI consumers and the TUI.                                                                                    |
| `ExecutorOwnership`    | `ExecutorOwnership`, `layer`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Whether this process owns the executor that settles accepted runs.                                                                                                           |
| `Forensics`            | `Refusal`, `Digest`, `digest`, `shellQuote`, `renderDiagnosis`, `eventLine`, `renderTranscript`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Projects a run's watch events into the transcript and diagnosis renderings.                                                                                                  |
| `Gc`                   | `defaultRetention`, `objectsDirectory`, `duration`, `databases`, `Failure`, `Sweep`, `sweep`, `failureMessage`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The retention pass over a project's databases, and what it could not open.                                                                                                   |
| `Init`                 | `ignoreRule`, `IgnoreStatus`, `isRepository`, `ensureIgnored`, `Seat`, `defaultSeat`, `template`, `Scaffolded`, `nameProblem`, `isValidName`, `scaffold`, `defaultName`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Scaffolds `flow.ts` or `flow.vibe` and ignores `.flows/`.                                                                                                                    |
| `Legacy`               | `terminalStatuses`, `Run`, `Database`, `read`, `refusal`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Reads a 0.x `smithers.db` read-only for the 0.x-project guard.                                                                                                               |
| `NodeControl`          | `Environment`, `ServerOptions`, `makeConfig`, `config`, `configFromArguments`, `projectSources`, `layerHostPlatform`, `layerGrantStore`, `layerGuardedPlatform`, `layerObserver`, `layerRegistry`, `databasePath`, `executionDatabasePath`, `EngineDurable`, `engineDurable`, `seatResolver`, `layerSeatResolver`, `layerSeatEvaluator`, `seatCandidates`, `layerSeatCatalog`, `supervisorStance`, `workspaceSshPrefix`, `testRunner`, `checkpointStore`, `testFlows`, `environmentDispatcher`, `layerEgressHttpClient`, `layerRebuildableRequestExecutor`, `rebuildableTransport`, `layerExecutor`, `layerControl`, `layerOutput`, `layer`, `layerMemoryRemote`, `layerMemory`, `layerServer`, `layerGateway`, `layerServerBearerAuth`, `layerServerNoopAuth`, `accountPoolDefaultModel`, `scopedSeatResolver`, `layerObserve`, `Platform`, `platform`, `make` | Assembles Node configuration, Control, the run executor, output, and the served gateway.                                                                                     |
| `NodeOutput`           | `resultNodeId`, `Node`, `project`, `find`, `notFound`, `render`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Reads one registered node output from the node-output projection.                                                                                                            |
| `Output`               | `Format`, `Rendered`, `Service`, `Output`, `renderValue`, `maximumDepth`, `maximumMembers`, `maximumOutputBytes`, `make`, `layer`, `exitCode`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Renders deterministic human or JSON output through an injectable service.                                                                                                    |
| `Project`              | `legacyMarkers`, `root`, `localRoot`, `legacyRoot`, `stateDirectory`, `logDirectory`, `logFile`, `flowsDirectory`, `legacyDatabases`, `legacyState`, `legacyNotice`, `ProjectRoot`, `LegacyState`, `MigrationRoot`, `layer`, `assertRoot`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Resolves the rc.0 project root, the 0.x root `migrate` converts, the state directories, and the 0.x state beside them.                                                       |
| `Providers`            | `order`, `compatible`, `compatibleKey`, `providerKey`, `defaultSeat`, `seatAliases`, `decisionSeat`, `expandSeat`, `isDecisionSeat`, `seatRefusal`, `starterSeats`, `detect`, `claudeCodeLogin`, `claudeCodeSeats`, `claudeCodeModel`, `claudeCode`, `NoSeatError`, `SeatSyntaxError`, `noSeatMessage`, `chooseSeat`, `seatDescriptions`, `describeSeat`, `codexModel`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Which model seats this machine can run `smthrs suggest` on, and which one it runs.                                                                                           |
| `Serve`                | `loopbackHosts`, `defaultBind`, `Mount`, `mounts`, `isLoopback`, `Bind`, `Ready`, `GatewayHost`, `refuse`, `workspaceHash`, `health`, `banner`, `host`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | The gateway bind rule, the mount list, and the banner rendered from it.                                                                                                      |
| `Suggest`              | `Implementation`, `Outcome`, `exitStatus`, `Implement`, `Options`, `isDirectory`, `suggestionDocument`, `seatDocument`, `outcomeDocument`, `introLine`, `streamLabel`, `wroteNote`, `run`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Reads the project, streams the ways Smithers can help, and implements the one picked.                                                                                        |
| `Ui`                   | `brand`, `cleanupTimeoutMillis`, `Check`, `Spinner`, `StreamOptions`, `Streamed`, `PickOptions`, `ConfirmOptions`, `Service`, `Ui`, `Options`, `isInteractive`, `make`, `renderChecklist`, `levelWord`, `layer`, `current`, `prompting`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Interactive human rendering: brand line, log lines, spinners, streamed suggestions, prompts, and the plain-line fallback.                                                    |
| `Unsupported`          | `migrationUrl`, `RemovedVerb`, `removedVerbs`, `RemovedFlag`, `removedFlags`, `message`, `flagMessage`, `verbError`, `refusal`, `isReservedFlow`, `reservedFlowError`, `flagError`, `findFlag`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | The removal surface: removed verbs, removed flags, reserved flow ids.                                                                                                        |
| `Update`               | `packageName`, `registryUrl`, `Status`, `isNewer`, `compare`, `render`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Compares the installed version with the registry's latest.                                                                                                                   |
| `Verb`                 | `Verb`, `shipped`, `subcommands`, `names`, `find`, `select`, `startsRuns`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | The shipped verb catalog, lookup, and which verbs can start or resume a run.                                                                                                 |
| `Version`              | `packageVersion`, `readVersion`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | The version declared by the installed `@smthrs/cli` package metadata.                                                                                                        |
| `bin` / `smthrs`       | side-effect entry point                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Runs the `Cli.makeCli` tree through `cli/Entry`, and hands hidden flat aliases to `Command.cli` through `cli/LegacyBin`; installed as `smthrs`, with `smithers` as an alias. |
| `Audience`             | `Mode`, `Options`, `Policy`, `Marker`, `markers`, `resolve`, `fromArguments`, `incurArguments`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Pure, injectable human/agent detection and a shared policy for structured results, progress, and prompting.                                                                  |

The existing Effect embedding API remains supported:

The native host runs flows and completion judgments on configured subscription seats. Use `SMITHERS_OPENAI_AUTH=chatgpt` after `codex login`, a logged-in Claude Code (`claude-code:*` seats), or the backend's connected account pool. No provider API key or gateway key is required. An unavailable subscription or invalid judgment fails closed; subscription routes never fall back to API keys. Remote clients use the server's configured seats.

```ts
import { Command, NodeControl, Version } from "@smthrs/cli"
import { Effect } from "effect"
import { Command as Cli } from "effect/cli"

const config = NodeControl.makeConfig(
  ["--remote", "http://127.0.0.1:3000"],
  process.env,
  process.cwd()
)

const main = Cli.run(Command.cli, { version: Version.packageVersion }).pipe(
  Effect.provide(NodeControl.layer(config))
)
```

`@smthrs/cli/package.json` is exported for package metadata. `internal/*` and nested `*/index` subpaths are not public.

| `Catalog` | `catalogDescriptors`, `CatalogDescriptor` | Packaged product operation descriptors. |
| `CatalogRequest` | `CatalogRequestError`, `catalogRequest`, `CatalogHttpBinding`, `CatalogHttpRequest` | Shared HTTP request encoding. |
| `BackendCommands` | `definitions` | Backend command argument and option schemas. |
| `IssueTodoDraft` | `issueTodoDraftRequest`, `readIssueTodoDraft`, `IssueDraftSource` | Drafts a TODO from a GitHub issue. |

The conditional `@smthrs/cli/tui-native` subpath selects the vendored Node or Bun runtime.

### Subpath-only modules

These nested modules are exported as `@smthrs/cli/<dir>/<Module>` only. The root entry point carries no namespace for them, and the table above does not list them.

- `@smthrs/cli/cli/Arguments`
- `@smthrs/cli/cli/Compatibility`
- `@smthrs/cli/cli/ControlBridge`
- `@smthrs/cli/cli/ControlCommands`
- `@smthrs/cli/cli/Entry`
- `@smthrs/cli/cli/EnvironmentCommands`
- `@smthrs/cli/cli/Generate`
- `@smthrs/cli/cli/HistoryCommands`
- `@smthrs/cli/cli/LegacyBin`
- `@smthrs/cli/cli/Presentation`
- `@smthrs/cli/cli/TokenCommands` — Scoped gateway credentials.
- `@smthrs/cli/cli/RunProgress`
- `@smthrs/cli/evaluation/EvalCli`
- `@smthrs/cli/evaluation/Evaluation`
- `@smthrs/cli/history/ExecutionTarget`
- `@smthrs/cli/history/History`
- `@smthrs/cli/history/Workspace`
- `@smthrs/cli/operator/Credentials`
- `@smthrs/cli/operator/Integrations`
- `@smthrs/cli/operator/Memory`
- `@smthrs/cli/operator/Store`
- `@smthrs/cli/operator/TriggerPlans`
- `@smthrs/cli/operator/Triggers`
- `@smthrs/cli/suggest/Brief`
- `@smthrs/cli/suggest/Checklist`
- `@smthrs/cli/suggest/SuggestFlow`
- `@smthrs/cli/diagnosis/Why` — Pure run diagnosis: why-rebuild, what-changed, first-failure, why-waiting.
- `@smthrs/cli/diagnosis/WhyRender` — Human and machine rendering for `Why` diagnoses.

`@smthrs/cli/cli/LegacyBin` runs the retained command line at import, like `@smthrs/cli/bin`; both are declared in `sideEffects`.

Every export of every namespace is on the [API reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/docs/api.md), and [Embed the command tree](https://github.com/smithersai/smithers/blob/main/packages/smithers/docs/guides/embed-the-command-tree.md) is the guide.

Control servers bind `127.0.0.1` by default. See the [control-plane guide](https://github.com/smithersai/smithers/blob/main/packages/smithers/docs/guides/serve-the-workspace-gateway.md) before opting into a non-loopback bind.

`SMITHERS_TOKEN` is the preferred credential channel and overrides the saved
login for remote commands. Without it, remote commands use the login saved by
`smthrs auth login`. Credentials are not accepted as command-line flags.

## Exit codes

`smthrs` uses one status vocabulary, so a script can branch on it.

| Code  | Meaning                                                                                             |
| ----- | --------------------------------------------------------------------------------------------------- |
| `0`   | The command did what it was asked.                                                                  |
| `1`   | The command failed, or the run it reports settled `failed`.                                         |
| `2`   | A legacy invocation was invalid, or explicit confirmation was missing; Incur argument errors use 1. |
| `3`   | The run is parked at `waiting-approval`. Resolve it through `smthrs approvals` and resume.          |
| `5`   | An evaluation failed to produce conclusive results.                                                 |
| `130` | The run was cancelled or interrupted.                                                               |
| `143` | The run was terminated.                                                                             |

Codes 3, 130, and 143 report a run outcome rather than a failure of the command, and are decided from the control receipt alone. See [the CLI reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/docs/reference/cli/README.md) for the per-verb detail.

## Environment

rc.0 reads a closed set of variables, all listed by `Environment.names`. The ones an operator sets most often:

| Variable                                 | Meaning                                                                                             |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `SMITHERS_REMOTE`                        | Fallback for `--remote`.                                                                            |
| `SMITHERS_TOKEN`                         | Preferred credential channel; avoids argv exposure.                                                 |
| `SMITHERS_MCP_CONFIG`                    | Fallback for `--mcp-config`.                                                                        |
| `SMITHERS_GITHUB_CREDENTIAL_IDS`         | Comma-separated stored credential IDs the host authorizes for GitHub diagnostics; empty by default. |
| `SMITHERS_CREDENTIAL_KEY`                | Base64-encoded 32-byte host key for encrypted credential add, rotate, and resolution.               |
| `SMITHERS_BACKEND`                       | SQLite only. Any other value exits 1 with `unsupported_database`.                                   |
| `SMITHERS_DETACHED_ADMISSION_TIMEOUT_MS` | How long `flow start -d` waits for its child to report admission.                                   |

Provider keys (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `OPENROUTER_API_KEY`, `CEREBRAS_API_KEY`) are read by the seat resolver, not by the CLI itself. `smthrs doctor` reports which are present.

## MCP

`smthrs --mcp` serves Incur's generated command surface on stdio. `smthrs mcp add` registers it with a supported agent; use `smthrs mcp add --help` for client selection. The CLI schemas also drive MCP arguments, so target and operator commands share their command-line contracts. Long-running host commands marked `mcp: false` are omitted.

Reserved `system/*` flows remain unavailable through normal flow discovery and launch.

`--mcp-config <path>` is the other direction: it connects MCP servers the local executor projects into a run's flow catalog. It is meaningless against `--remote`, where the executor is not this process's to configure.

## Resource bounds

Native health observation stops probes before releasing its durable discovery
registration. Due timers remain registered while probe finalizers finish, and
the same discovery lineage resumes when the host reopens under the same poll
plan. A build that changes the poll's callbacks uses its own registration and
lineage, leaving older timers for that build to resume after a rollback. If
discovery stops on a failure or defect, the host logs its cause; ordinary
shutdown interruption stays quiet.

Finite CLI history projections retain at most 50,000 events and 16 MiB, with a 1 MiB per-event cap. Follow mode applies the per-event cap without retaining prior events. Rendered output accepts at most 128 nested levels, 10,000 data members, and 4 MiB of UTF-8 output. Exceeding a bound fails with a typed resource or rendering error instead of truncating or executing caller-owned objects.

`smthrs bug "summary" --run <id> --dry-run` previews the redacted payload and endpoint. Only the named run is included; omitting `--run` includes no runs. Posting requires `--yes` or confirmation on a TTY, after the exact payload is printed.

`approvals approve`, `approvals deny`, and `flow start` are absent from MCP discovery and dispatch, so an agent cannot approve or launch its own plan.

## Integration test inputs

The declared CLI test target schedules files in one Vitest pool with six
workers, retaining its configured coverage gate. Its Node and content-validated
VibeLang compile caches are shared with CLI children and removed with the
target's scratch directory.
Shared test setup preserves an explicit Node cache and removes only the cache
it creates when none was supplied.
V8 workers keep Node's compile cache disabled. A separate run-owned reference
enables it only in CLI children whose coverage is not being collected. Explicit
cache opt-outs and external `NODE_V8_COVERAGE` collection remain in force.
The offline native-host preload follows child CLI processes and stays out of
compiler worker threads. Per-file results remain visible before suite completion.
The native peer-recovery file leads cold runs: its eight long process scenarios
must start before the source-size ordering reaches its small file.
Run log following drains through the control journal's committed terminal status;
an earlier engine cancellation observation does not close the stream. If that
engine is terminal and the recorded local writer is proven dead by the existing
PID probe, following drains and exits without changing either store. Foreign,
missing and unreadable ownership retain the committed-state wait.
The coverage target follows `vitest.config.ts`. Process-killing cases stay in
the serial `:faults` target, using `vitest.faults.config.ts`.

Credential isolation and credential-cache integration cases use real native
storage. Linux runners need `dbus-daemon`, `gnome-keyring-daemon`, and
`secret-tool` (Debian packages `dbus`, `gnome-keyring`, and `libsecret-tools`).
Each suite starts a private D-Bus session and keyring under its temporary
home; missing prerequisites fail setup rather than skipping these cases.
Native flow journeys also need the built `smithers-jj-export` helper on the
host's configured helper path (`SMITHERS_WORKSPACE_JJ_EXPORT_BINARY`).

History PostgreSQL cases need `SMITHERS_HISTORY_TEST_PG_URL` (or
`SMITHERS_TEST_DATABASE_URL`) pointing to a reachable disposable test server;
without a URL, only those cases skip with that reason. Tracked-source cases
need checkout metadata or `SMITHERS_TEST_TRACKED_SOURCE_FILE`, a newline-separated
inventory produced by `jj file list --ignore-working-copy .smithers` in the
source checkout. A runner that excludes VCS metadata sets
`SMITHERS_TEST_SOURCE_MIRROR=1` so stale slot metadata cannot substitute for the
source inventory. Latitude supplies both the inventory and a real PostgreSQL
server; its CLI suite executes these cases.
