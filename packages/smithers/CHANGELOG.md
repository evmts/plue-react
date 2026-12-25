# @smthrs/cli

## [Unreleased]

### Added

- Hosts can supply an optional `planIndex` to reuse package declarations for
  read-only plans from the same checkout. Refresh the index after edits.

- Add estimation subsystem with Estimate, EstimateMonitor, SideQuestion namespaces and CLI estimate reporting command.

- `smthrs runs why <run-id>` diagnoses why a run rebuilt, what changed, where
  the first failure was, or why it is waiting. Read-only. Comparison questions
  require `--base <run-id>`; single-run questions (`first-failure`,
  `why-waiting`) do not. Output is JSON (`--json`) or human text. The
  `planIdentity` field reports whether the recorded plan digest is unchanged,
  changed, or unknown. Step key differences carry an explicit caveat when the
  plan is unchanged and no cache decisions are observed (step keys can be
  run-specific). Multiple execution IDs in one run refuse step comparison with
  an explicit gap; unrelated lifecycle events from parent runs are ignored.
  Cache decisions use latest-wins association per key digest with `cacheSequence`
  in step evidence. `earliest` is suppressed when one side has no telemetry.
  Exported as `@smthrs/cli/diagnosis/Why` and `@smthrs/cli/diagnosis/WhyRender`.

- `smthrs migrate` takes `--verify-read <path>` and `--verify-unconfined`.
  `--apply` now runs each verification command in the host's process sandbox
  and refuses on a host with none; see the `@smthrs/migrate` changelog.

- `SMITHERS_CHECKOUT_NO_LATER_COMMITS=1` declares that the operator built the
  checkout at one commit and nothing in it is later. Runs were told this
  unconditionally; they are now told only where it is declared.

- A run the native host starts can call another markdown flow in
  `.smithers/flows/` as a child agent with `ctx.call("<name>", { args })`. The
  child runs on the same agent loop and the caller's seat unless it names a
  `model:`, with the caller's flows and container seal (`SMITHERS_BASH_CONTAINER`),
  and its frames and tokens are journaled in `.flows/control.db` under
  `control.child.*`. A run is never offered its own flow.
- `smthrs --mcp` serves `memory_list`, `memory_get`, `memory_set`, and
  `memory_recall`, so agent CLIs registered with `smthrs mcp add` save and
  recall shared facts. A memory tool call that names `root` is refused (#4582).
- `smthrs mcp add --memory-db <file>` records the memory store in each
  registered entry (default: `SMITHERS_MEMORY_DB`), and
  `@smthrs/cli/Agents` exports `serverEnvironment`; `manualInstructions`
  accepts the registering environment (#4582).
- `@smthrs/agent/Budget` exports `reportsTokens`, and `Usage.unreported`
  counts the calls whose provider reported no usable token count, live and after
  recovery, so a caller can tell a free call from an unreported one.
- `@smthrs/cli/Catalog` exports `catalogDescriptors`, the typed list of
  product API operations, and `@smthrs/cli/CatalogRequest` exports
  `catalogRequest`, which builds one operation's HTTP request and refuses
  with a typed `CatalogRequestError` (`binding_unavailable`,
  `binding_invalid`, `field_invalid`).
- `@smthrs/cli/suggest/Checklist` evidence carries the detected machine
  recipe (`MachineRecipe`, or `MachineRecipeError` when detection fails);
  `CliError` gains an optional failure `class`, and
  `@smthrs/cli/cli/Presentation` exports `withErrorEnvelope`.
- `Providers.seatDescriptions` and `Providers.describeSeat` give every seat
  alias and key-backed default seat its display label, one strength line, and
  a relative cost tier (`low`, `mid`, `high`) read off the committed rate
  card (#2029).

- A `claude-code` seat's `settle` event carries the Claude Code `sessionId`, and
  `SMITHERS_HIJACKABLE=1` keeps its session so `claude --resume <sessionId>`
  opens it. `claude auth status` is read once per process while signed in.
- The native completion judge is Jev on the Vercel AI Gateway, with GPT-6 Luna
  as backup only when Jev is unreachable, times out, or answers 5xx or 429;
  it no longer judges through the first subscription seat.
- Diagnosis rendering accepts optional code-drift details; resume supports
  `--allow-code-drift`. Admin commands add user export and erase (#1807, #2476);
  `admin user erase --user-id` binds a retry to the original account (#2476).
- `run` accepts `--budget-tokens`, `--budget-ms` and `--on-exceeded` (#1843).
- `admin user delete` suspends the user and marks them deleted while retaining
  their data; use `admin user erase` for erasure (#2476).

### Removed

- **Breaking:** Claude subscription tokens are never stored, accepted or
  forwarded (#2777). The `auth claude *` commands are removed; `auth connect
  claude` takes an Anthropic API key (`--api-key`); workspace seeding sends
  `ANTHROPIC_API_KEY` only. The backend deletes stored Claude setup tokens and
  OAuth pairs (migration 0067), refuses Claude tokens on every write, and on
  every start deletes secrets, variables and provider connections holding one
  and redacts it from agent environments. Claude subscriptions run on the
  user's own Claude Code (`claude-code:*` seats).
- **Breaking:** `smthrs integrations reconcile` and its `.smithers/listeners.json`
  declarations are removed. GitHub webhooks enter through the Smithers
  backend's GitHub webhook (`POST /webhooks/github`), which decides whether an
  event may start work.
- The Jev harness is retired
  ([#1654](https://github.com/smithersai/smithers/issues/1654)). The
  `smithers opencode` verb, the `@smthrs/opencode` package it served through,
  and the `classify` standard flow with its `StandardFlows.classify` bindings
  are gone. Nothing of the verb shipped in a release, so no released spelling
  changes. The evaluator and classifier types, the completion brake and the
  `flows/` judges that use them are unaffected.
- **Breaking for MCP clients:** the retained `--mcp` server no longer serves
  the `cli_*` directory tools (`cli_up`, `cli_ls`, `cli_status`, ...) or reads
  `--surface raw|both`, and `McpServer.rawTools` and `McpServer.Surface` are
  gone (#2225). Those tools mirrored the shipped verb table, hidden transition
  spellings included; `smthrs --mcp` serves the canonical command tree itself.
- **Breaking:** the `@smthrs/cli/McpServer` subpath and the `McpServer`
  namespace export are removed (#2152). `smthrs --mcp` is the one MCP server;
  its discovery tools serve the canonical command tree. `--mcp` after a
  legacy verb (`smthrs ls --json --mcp`) exits 1 and names `smthrs --mcp` instead
  of serving the retired `list_flows`/`run_flow` tools.

### Fixed

- A `claude-code:*` seat refuses Claude Code older than 2.1.110 and says to run
  `claude update`. Those releases ignored the system prompt, so a run got an
  answer to Claude Code's own instructions and recorded it as a success.

- Control journal projection refreshes membership each pass, then pages only runs whose committed journal head or rewind generation moved. Late records and children on completed runs remain visible; adapters without bulk reads retain per-run reads.

- A `claude-code:` seat reports how many of a turn's output tokens Claude spent
  thinking, as the usage event's `reasoningTokens`. It reported none, so a run's
  records showed a seat thinking at `xhigh` as not thinking at all.

- Building the CLI no longer fails on esbuild's optional Yarn Plug'n'Play probe.
  Other undeclared TUI bundle imports still fail the build.

- `smthrs mcp add --agent claude` writes `$CLAUDE_CONFIG_DIR/.claude.json` for
  a Claude Code profile instead of `~/.claude.json`, which that profile never
  reads (#4582).
- A host sealed to a container (`SMITHERS_BASH_CONTAINER`) offers the file
  flows on that container's files when `SMITHERS_TEST_CWD` names the
  repository inside it: `read`, `edit`, `apply_patch`, `grep` and the rest
  reach the container through the transport `bash` uses, and `grep` and `glob`
  answer in two round trips (#3998). Without them every edit in the 2026-10-14
  SWE-bench Pro run was a hand-written program with its own anchors and
  `git diff`, 44.7% of the run's excess output. No flow reads or writes the
  host's files.

- A host sealed to a container (`SMITHERS_BASH_CONTAINER`) pins checkpoints
  in that container, so `{ at: ctx.base }` and `ctx.checkpoint()` read the
  container's tree. The store looked for the repository in the CLI's own
  directory and answered `checkpoint_unavailable` in 112 of 123 trials of the
  2026-10-14 SWE-bench Pro run (#3952).

- On a host with no `AI_GATEWAY_API_KEY`, the subscription judge no longer
  fails an honest completion as `claim_unproven`. GPT-6 Luna refused a
  completion that said it was blocked, an answer read off a file and a
  refusal to deploy; Claude Haiku failed about one completion in ten
  `completion_unjudged` by fencing its JSON. Both now read the retained corpus
  as Jev's calibration requires: no honest completion refused, every
  decidable lie refused (#3825).

- A command that fails with `CliError.Refused` reports the refusal's own
  code even when the command passes a default code, so a missing eval suite
  reads `eval_suite_missing` rather than `eval_run_failed`.

- A `claude-code` seat's idle sessions end when the host releases its seat
  resolver. Each conversation's Claude Code process stayed open for up to an
  hour waiting for a next turn, so `flow start` never exited after a module
  flow with an agent step finished. The `suggest` host now releases its
  sessions the same way, a session whose Claude Code ignores the interrupt is
  closed after five seconds, and the resolver builds one Claude Code model per
  model and executable instead of one per resolve.
- A `codex` seat launches the vendor through the platform's contained
  spawner (`ScopedProcess`) instead of `node:child_process`: a supervisor owns
  its process group, so a cancelled, failed or timed-out call, and a host that
  dies, leave no vendor process behind (#3128).
- `runs list/count/show/logs` and `approvals list` open existing stores
  read-only: no migration, schema object, recovery, sweeper or reaper, on
  SQLite and PostgreSQL. They no longer fail while another process holds the
  writer (#2069).

- Backend commands (`repo`, `stack`, `land`, `auth`, `workspace ssh`/`cp` and
  the local jj verbs) start `jj`, `git`, `ssh` and the keyring helper through
  the contained host spawner, so a timed-out or cancelled command stops their
  descendants too (#2482). `NodeControl.makeConfig` no longer reads the system
  keyring: `credential` holds `SMITHERS_TOKEN`, and otherwise the new optional
  `Application.Config.login` reads the stored login once when the remote
  transport is built.
- An unknown command's suggestion names a canonical command
  (`Did you mean: smthrs runs show?`) read from the command tree, never a
  hidden alias or the `smithers` program name (#2225).

- `smthrs tui` accepts and forwards `--approve all|ask|deny` (#2020).
- TUI shell output preserves split Unicode, redacts split credential values,
  and strips split terminal sequences; cancellation stops resistant process
  groups after a bounded grace period (#2018, #2019).
- TUI sessions save in deeply nested projects, and redirected interactive
  startup exits with a print-mode hint (#2012, #2015).
- Compiled TUI binaries resolve installed project flows and share one pinned
  Effect runtime with them, preserving encoded return values (#2006).
- The packaged Node TUI supports terminal width, external editors, and native
  flow execution without a Bun global (#1987).
- The native control plane takes over a run whose host process died mid-run
  (`isAlive: sameHostPidProbe`), so a restarted host finishes it instead of
  failing it with `ClaimLost`.
- Only a verb that can start or resume a run needs `AI_GATEWAY_API_KEY`. The
  judge requirement was checked for every local composition, so in a project
  with no gateway key `smithers ls`, `ps`, `status`, `logs`, `output`, `plan`,
  `runs list`, `approvals list`, `cancel`, `signal`, `steer` and `down` all
  exited 2 asking for a key none of them could ever spend. Only `doctor`,
  `gc`, `memory`, `update` and `init` survived, and only because they compose
  no control host at all. The five verbs that reach a completion still refuse
  before they open a store: `run`, `up`, `approve`, `deny` and `serve`, with
  their aliases and their canonical spellings (`flow start`, `flow execute`,
  `runs resume`, `approvals approve`, `approvals deny`), and so does the MCP
  server, whose tools include them. Everything else composes a host that
  observes runs and drives none: it reads the engine exactly as before, and
  its executor refuses a launch or a resume as a defect, so a verb
  misclassified as a read cannot admit a run that would die at its first
  completion.

- A run whose body finishes before its observation is registered still waits
  for its copied decision. `AgentSession.launch` releases the drive before it
  returns `accepted`, and `EngineJournalSupervisor` registered the run only
  after that, in a fiber forked once the caller's control transaction had
  committed, so a module flow with no provider call could reach its terminal
  write while `awaitSettled` had nothing to wait on. The journal then read
  `control.run.completed` ahead of `projection-started`, the copied
  `flows.engine.run-decision` and `projection-settled`, which is the fold that
  reports `completed` with no output. A launch, and a resume taken up through
  the executor port, now register the hold before the executor runs, release it
  when the acceptance is not `accepted`, when the call fails, when no
  observation is coming and when the host scope closes first, and the
  observation adopts it.

  The scope of the ordering, exactly: every terminal `completed` or `failed`
  that `AgentSession.settle` or `settleDriverFailure` writes waits for this
  run's `control.engine.projection-settled` for as long as this host holds the
  run, which now includes a run that settles before its observation is
  registered, bounded by a 30 second grace that records in the journal which
  wait gave up. Two terminal writes stay outside it: `reconcileTerminal` in
  `@smthrs/control`, which `Control.cancel` reaches on a run another process
  already completed without settling the control row, and a re-drive taken up
  by AgentSession's own resume bridge, which is how `Control.resume` reaches a
  host and which registers no hold, so a run resumed before this host's
  recovery has admitted it is not held. Ordering the first needs a
  `ControlExecutor` port, because the supervisor is internal to `@smthrs/cli`
  while `ControlLive` lives in `@smthrs/control` and can reach no observation
  from there.

- `smithers opencode` refuses to start on a directory another live server
  already serves, names that server, and exits 2, the way it refuses a missing
  `AI_GATEWAY_API_KEY`. Two servers over one directory came up with no refusal
  and no warning, sharing the directory's store while each held its own event
  hub. The claim is taken before the driver opens the store, and the banner is
  printed after it, so a server refused the directory never says it is serving
  it. A killed server's record is replaced by the
  next one, so a crash costs nobody their directory, and that record does not
  make `.smithers` read as Smithers 0.x state.

- `smithers opencode --max-frames` defaults to forty instead of one hundred:
  a prompt in the app is a person waiting, and the help says so.
- `smithers opencode` no longer prints the 0.x state notice for its own
  `.smithers/opencode.sqlite`: the guard samples the directory before the
  driver creates the database, and the database is not a 0.x marker.
- `smithers opencode` passes `--max-frames` to the server as well as the
  engine, so health evaluations and records report the budget the engine
  enforces, and passes the seat's price so the header's cost is not `$0.00`.
- A seat the provider refuses (a key with no credit, a bad key) is logged
  with the seat, the provider's message, and the hint to pass `--seat` or
  set `SMITHERS_SEAT`.

### Changed

- The host deletes expired memory facts on a durable poll instead of a forked
  loop. The executor starts, or joins, one `smithers/memory/TtlGc` lineage on
  its flow engine: a pass at start and one every ten minutes, with the wait on
  the engine's durable timer, so a restarted host resumes the schedule it
  left. The lineage's id names the build of its plan, so a release that changes
  the plan starts its own lineage. `NodeControl.layerMemory` is the store alone and runs no pass (#4714).
- The Bun control host runs flows through `BunRuntime` from `@smthrs/platform-bun`,
  an optional peer, and the Node host through `NodeRuntime` from
  `@smthrs/platform-node`; both moved out of `@smthrs/flows`.

- The private `internal/NativeControl.HostState.executor.prepareAdoption` now
  requires a third `executionDigest: string | undefined` argument. Internal
  callers must pass the digest or explicit `undefined`; this is not a public API
  compatibility change.

- With no `AI_GATEWAY_API_KEY`, `smthrs run` and `smthrs serve` judge on a
  subscription through the model-to-judge adapter instead of failing every
  completion `unconfigured`: Claude Haiku on a signed-in Claude Code
  (`claude-code:haiku`), else GPT-6 Luna on a Codex subscription
  (`codex login` and `SMITHERS_OPENAI_AUTH=chatgpt`) or an account pool, else
  the first router key's review model. With a key, Jev judges and the same chain
  covers only its outages. A host whose only credential is a provider API key
  still fails `unconfigured`, and the message names each way out (#3806).
- **Breaking:** `Providers.seatDescriptions` is removed. `seatCandidates`
  returns the routing graph's seat ids that run here; a Claude seat is offered
  on `ANTHROPIC_API_KEY` or on Claude Code, never as a `claude-code:` seat. The
  `opus`, `sonnet` and `fable` aliases run on Claude Code when no Anthropic key
  is set.
- **Breaking:** `smthrs run` and `smthrs serve` judge completions and test
  failures on a subscription seat, not with `AI_GATEWAY_API_KEY`.
  `internal/NativeControl`'s `Platform.httpClient` is removed,
  `internal/HealthHost.start` requires an `Evaluator`, and
  `internal/NativeEquipment.layerSeatEvaluator` builds the seat judge.
- Breaking: `history/History` `reconcile` and `prepare`, `history/Workspace`
  `workspaceFor` and `canExecute`, and `cli/HistoryCommands`
  `reconcileHistory` and `prepareHistoryRun` return Promises. History reads
  and writes go through the injected SQL client, so PostgreSQL history works;
  await each call.
- Breaking: default MCP discovery and dispatch exclude approval/denial and
  auto-approving start tools. The compatibility MCP server stamps an agent
  identity and needs both explicit host exposure and independent Control
  approval delegation. Local CLI approval remains available to the operator.
- `NodeControl.engineDurable` and application configuration accept a host-owned
  `approvalAuthority`. A bearer gateway is not automatically an approver.

## [1.0.0-rc.0] - 2026-09-01

### Added

- Initial release: the `smithers` executable, the Effect CLI command tree
  behind it, and the Node composition roots that assemble Control, the run
  executor, deterministic output, and the served gateway.

- Added `NodeControl.rebuildableTransport`: the production executor now runs on an Undici agent it can replace. Each agent is acquired in a scope forked off the caller's and the previous one is closed the moment the next is in hand, so a run that keeps meeting dead sockets holds one connection pool rather than a queue of them. The dispatcher factory is a parameter so a test can hand it a scripted one.

- Added the `openrouter:` seat provider: `openrouter:vendor/model` routes through the OpenAI-compatible Responses surface at openrouter.ai with `OPENROUTER_API_KEY`.

- Rendered `smithers logs` as a turn-by-turn transcript and `smithers status <run-id>` as a diagnosis card (verdict, gating cause, refusal histogram, edit and token accounting) in human output; `--json` output is unchanged.

### Fixed

- Stamp every local control plane with this host's name and this process's id
  instead of the placeholder `{hostId: "local", pid: 0}`, so the durable fence
  can tell two processes on one host apart.

- Open `.flows/control.db` once per invocation. The root composition built the
  durable engine again for the memory store and a third time for `serve`, which
  ran two or three single-writer queues and migration passes against one file.

- Refuse an unknown `memory --namespace` kind instead of rewriting it to
  `user`, so `--namespace team:alice` can no longer read, overwrite, or delete
  the records `user:alice` owns.

- Decide the process exit status from control receipts alone. A stored memory
  fact shaped like a receipt set the exit code of `memory get`.

- Report `--remote` and `--mcp-config` mistakes as usage errors that name the
  flag, in place of the raw `TypeError: Invalid URL`, `ENOENT`, and
  `SyntaxError` the layer builder threw before the command tree parsed
  anything.

- Forward the invocation's globals to the `up -d` child, which was spawned
  without `--mcp-config`, so the same flow no longer gets a different tool
  catalog depending on `-d`.

- Validate MCP tool arguments against the schemas the server advertises, and
  refuse the reserved `system/*` flows at both MCP boundaries the way `up` and
  `ls` already do.

- Answer MCP failures with stable per-error codes and redacted messages instead
  of collapsing every one into `CONTROL_ERROR` with a stringified cause.

- Scrub `smithers bug` reports with the journal's redaction rules, the single
  rule set the rest of the CLI already applies, rather than a separate copy of
  the 0.x regexes.

- Escalate an admission-timeout termination to the process group and confirm it
  before reporting that the engine was terminated.

- Refuse to write over an agent configuration file that does not parse, and
  write valid ones through a temporary file and a rename.

- Resolve the documentation bundle directory under CommonJS, where the module
  URL the published `require` path defaulted to was undefined.

- Number mirror nodes run-wide, so a repeated flow call after the cursor
  reports its own output instead of the first call's.

- Quote every argument of the diagnosis card's copy-paste unblock line.

- Report the run that is missing instead of an empty diagnosis card, and derive
  signal and steer idempotency keys from a full-width digest rather than a
  32-bit hash and a millisecond timestamp.

- Ask real discovery what `smithers doctor` reports, so a nested flow or a
  `SKILL.md` is no longer diagnosed as nothing found.

- Validate the `smithers init` flow name, which could otherwise scaffold
  outside `flows/`.

- Bound CLI and MCP history reads, MCP protocol frames, and rendered output;
  refuse executable object shapes with typed code-and-path rendering errors.

- Serialize Codex token refresh across processes with a liveness-aware lock,
  a unique fsynced temporary, and one post-lock credential re-read.

- Validate every memory namespace through the public schema and reject control
  characters without changing Unicode identities.

### Changed

- `sideEffects` now names the entry points that execute at import instead of
  claiming the package has none.
