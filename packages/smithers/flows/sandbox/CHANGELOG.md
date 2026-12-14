# @smthrs/sandbox

## [Unreleased]

### Added

- The CI checkout action passes the validated plan as an optional third argument to
  `CiJob.Machine.checkout`. A host can check commands against an operator approval before
  allocating a machine. Existing two-argument implementations keep working.

- `SandboxTools`' `read` takes `encoding: "base64"` and answers the file's
  exact bytes as base64. A text read decodes the bytes as UTF-8, so an image,
  a font, an archive or text in another encoding came back with its invalid
  bytes replaced by U+FFFD, and a caller that committed it committed the
  damage.

### Fixed

- Image-based AWS sessions reclaim crash-left task definitions even when no task remains; every image acquisition now needs `ecs:ListTaskDefinitions` permission. Directory and existing-container sessions take bootstrap variables through `hostEnvironment`, and the installation and session docs list the current dependencies and providers.

- `SandboxMerge.apply` reports `base_not_found` when a failed fetch leaves
  the work's base absent, including repositories without remotes. The original
  fetch failure remains available in `MergeError.cause`; lock contention
  remains retryable.

- `CommandSandbox` `acquire` fails with what the transport printed when the
  transport could not run the guest probe, such as an `ssh` that cannot reach
  the machine or cannot be started: `unavailable` with "`<name>` could not be
  reached: it exited `<code>`: `<stderr>`". Since pidfiles moved to a
  directory per user, `acquire` read the probe's empty output as a guest that
  "reported no numeric user id" and dropped the transport's own error.

- Two concurrent `Sandbox.job` starts with one key both return the handle.
  The start that lost the job directory asked whether the job had settled
  before whether its owner was alive; when the owner launched and exited in
  between, it took the job for abandoned and failed with `launcher failed
  (125):`. It now asks about the owner first.

- `Sandbox.job` starts a job on a loaded host. The launcher gave the detached
  worker 200 polls, about 2 s, to publish its pid and then abandoned the
  start, so a healthy start failed with `launcher failed (125):` and an empty
  stderr. It now waits while the launch it started is alive, up to 6000
  polls; a cancel tombstone or a removed job directory ends the wait, and a
  launch that ended without a pid keeps the 200 polls for a redelivered copy.

- A batched commit that loses a race for a file's lock is refused as stale.
  When the lock's holder released it between the refused `mkdir` and the
  check that the lock is there, the commit failed with `command_failed`; it
  now tries the lock again, three attempts in all.

- A batched snapshot of a path whose parent directory is missing reports
  `NotFound`, as `stat` on the container filesystem does. It reported
  `Unknown`, which a caller reads as a failed look rather than an absent
  path.
- Conformance checks now report an unproven kill when the survivor probe cannot run or exits with a status other than
  `0` or `1`, including guests without `pgrep`, instead of accepting a kill that may leave child processes alive.

- A Microsandbox session with a Nix environment no longer captures the provider's
  `flake.nix` and `flake.lock` as repository edits. The default environment
  directory is now `/var/lib/smthrs/nix/<slug>`, outside the checkout, so a
  session that edits nothing reports `Unchanged`.

- A batched commit of several files lands every file on a BusyBox guest
  (Alpine). The commit read each file's bytes from standard input with one
  `head -c` after another, and BusyBox's `head` reads past the bytes it
  keeps, so the second write found no input and the whole `apply_patch`
  failed with "Failed to write file". A commit of more than one write now
  spools standard input to a file once and cuts each write from it; a single
  write still reads standard input directly.

- A Linux session's batched commit holds the ordinary path's `.smithers-*.lock` directory for every file inside the
  guest, from before its final version check until it ends, and releases it on exit or `TERM`, `INT`, `HUP`, or
  `PIPE`. Two concurrent edits of one file no longer both report success while the second overwrites the first: one
  lands and the other is refused, and a held lock refuses the batch as it refuses the ordinary path.
- A Linux session's batched snapshot, commit, and listing keep a trailing newline in a path that passes through
  command substitution, as do `stat`, exclusive `writeFile`, `exists`, and `makeDirectory`. Writing `/work/a\n` no
  longer overwrites `/work/a`.
- A Linux session's batched commit no longer fails on a writable file whose owner the guest's user cannot assign: it
  rewrites the file in place, keeping its inode, owner, and mode, and a moved file keeps its own owner and takes its
  source's mode, as `@smthrs/std`'s ordinary path does. Other `chown` failures still stop the commit.
- A guest refusal worded `Operation not permitted` (`EPERM`) is `PermissionDenied`, as Node's filesystem reports it,
  so `@smthrs/std`'s ordinary path rewrites a file in place when a sandbox guest cannot assign its owner.
- A batched snapshot of a path whose parent is absent resolves it through its nearest existing ancestor, so a commit
  that creates the parent locks the name the ordinary path would.

### Changed

- `SandboxTools.execute` answers the call's own result type, `SandboxTools.ResultOf<C>`: a `run` call's answer is a
  `RunResult`, so a caller no longer checks `tool` before reading `stdout`.
- `SandboxMerge.apply` requires `@smthrs/jj`'s `RepositoryMutation` service
  instead of loading `@smthrs/jj/node/NodeJj` through a dynamic import, so the
  root imports no Node code even at run time. Node and Bun hosts provide
  `NodeJj.layerRepositoryMutation`. The microsandbox garbage collector reads
  Node's built-ins as feature detection and collects nothing on a host without
  them.

### Security

- `MicrosandboxSandbox.captureSnapshot` and `DirectorySandbox` forks remove one shared list of credential-only home
  files. Capture now also removes `.claude.json`, `.claude.json.backup`, `.config/anthropic`, and the SSH private keys
  `ssh` reads by default; forks now also leave behind git, netrc, PyPI, GitHub CLI, Cargo, AWS, Google Cloud, Gemini,
  Copilot, and OpenCode credentials and those SSH keys (#4685).
- `CommandSandbox` keeps pidfiles under `/tmp/.smthrs-sbx-<uid>`, made mode `0700` by `acquire` and every command, and
  refuses with `unavailable` a directory another user owns, so another user of a shared machine cannot redirect pidfile
  writes or signals. The guest needs `id` (#4685).

- `MicrosandboxSandbox` drops the `scripts` option: the pinned runtime rewrites registered scripts in the
  guest-writable `/.msb` share by path, so a guest link there could redirect the write to a host file (#3252).

- `MicrosandboxSandbox` gives a machine no network unless `network` or `networkPolicy` names one: the vendor's own
  default reaches the public internet (#3227). `Sandbox.NetworkPolicy` gains `"open"`, the explicit opt-in to a
  provider's unrestricted network; providers that cannot restrict the network accept only `"open"`, and Vercel and
  Daytona send it as `allow-all` and `networkBlockAll: false`. A sticky machine booted under another network, or
  recording none, is neither reattached nor revived, and `captureSnapshot` never starts a stopped machine that records
  none.

### Added

- The Linux sessions (`ContainerSandbox`, `ContainerSandbox.existing`, `MicrosandboxSandbox`, and `CommandSandbox` on
  Linux) implement `@smthrs/std`'s `Read.Batched` calls as three shell scripts, so the standard file flows take one
  transport call for `read` and `ls` and two for `edit`, `write`, and `apply_patch` (measured before: two, three, and
  eight to ten). `Sandbox.fileSystem` attaches a symbol-keyed member of `Session.files` non-enumerably.
- `ContainerSandbox.existing` serves the session contract over a container something else runs, through a transport
  of `@smthrs/std/Container`'s shape, so `Sandbox.hostContext` gives that container's files the same `FileSystem` a
  provisioned machine's have. It prepares nothing, declares no `kill`, and brings file bytes back as base64.
- A sandbox file probe whose utility answers `Permission denied` fails with `PermissionDenied`, as `EACCES` does on the
  platform implementations, rather than `Unknown`.

- Every provider takes `network: "none" | { allow: string[] }` (`Sandbox.NetworkPolicy`) (#1788). `VercelSandbox`
  maps it to `networkPolicy` and re-applies it to a resumed sandbox; `MicrosandboxSandbox` maps it to
  `disableNetwork()` or a deny-by-default policy and refuses to reattach a machine created under another;
  `ContainerSandbox` accepts `"none"`. Every provider that cannot enforce a policy throws at `make`.
  `MicrosandboxSandbox`'s `disableNetwork` is removed; use `network: "none"`.

- `MicrosandboxSandbox.make` takes `networkPolicy` (for example deny-by-default egress with a domain allowlist) and
  `rootDiskMib`; `captureSnapshot`, `hasSnapshot`, and `pruneSnapshots` capture a prepared machine's disk and manage
  the named snapshots machines boot from. The `Sdk` slice gains `rootDisk`, `network`, a handle's `stop` and
  `snapshot`, and `Snapshot.get`/`list`/`remove`.
- `pruneSnapshots` takes names to retain; `removeSnapshot` removes one snapshot.
- Snapshots are named `<family>.<member>` by `snapshotName`, and `snapshotFamily` reads the family back.
  `captureSnapshot` takes `family` and `member` in place of `name` and returns the name it wrote;
  `pruneSnapshots` takes the family and matches it exactly, so one family's prune can no longer remove
  another family's snapshots whose names merely started with the same text.
- `captureSnapshot` takes `secrets`, every credential value preparation was handed (empty for credential-free
  preparation). Before capture it removes the credential-only files of `/root` and every `/home/*` (git's store,
  `.netrc`, `.pypirc`, GitHub CLI, Cargo, and the Claude, Codex, and OpenCode sign-ins) and refuses a disk that still
  holds any secret's longest line, naming the files. `.npmrc` and Docker's `config.json` are searched, not removed. A
  secret whose longest line is under 8 bytes is refused before any guest call. A stopped machine is started for this.
  No snapshot restores a credential into later machines.

### Changed

- **Breaking for custom `MicrosandboxSandbox.Sdk` implementations.** The
  injected slice now matches the streaming and lifecycle surface of
  `microsandbox` 0.6: command handles expose `recv()`, `signal(number)`, and
  `kill()` in place of a collected result; machines and handles are removed
  with `destroy({ timeoutMs, force? })` in place of `stop()`; handles expose
  `configJson`, `refresh()`, and `modify()`; `Sandbox.listWith` lists machines
  by label with cursor paging; and `defaultBackendKind()` and
  `setDefaultBackend()` are required. Callers passing the real `microsandbox`
  module are unaffected.
- `MicrosandboxSandbox` sessions stream command output as the guest writes it,
  return from `spawn` once the command has started, and declare `kill`.
  Closing a spawn's scope before the exit, as an interrupted caller does,
  sends `SIGTERM` to the command and every process it started, then `SIGKILL`
  after a two-second grace, inside the five-second teardown bound.
- The descendant kill scripts shared by `ContainerSandbox`,
  `KubernetesSandbox`, `AwsSandbox`, and `MicrosandboxSandbox` stop the whole
  collected process set, signal it, and continue it. Signalling children
  before their parent let a shell parent woken by a child's death run its next
  statement before its own signal landed; on a single-vCPU microVM an
  interrupted `sleep 2; printf survived > file` wrote the file in 7 of 16
  runs, and in none of 16 after this change. A signal that itself stops or
  continues is delivered without the freeze.

### Added

- `MicrosandboxSandbox.reap` takes `retain`, which keeps a dead holder's
  machine by the labels its configuration records, such as a sticky workspace
  a resuming run will reattach.

- `MicrosandboxSandbox` machines carry the ownership labels
  `smithers.provider`, `smithers.owner`, and `smithers.holder`, exported as
  `providerLabel`, `providerName`, `ownerLabel`, and `holderLabel`, with the
  `owner` and `holder` options naming the installation and live holder;
  reattaching a machine relabels it to the new holder. `reap({ sdk, owner,
  isAlive })` removes one owner's machines whose holder is no longer alive,
  re-reading each before removal so a reattached machine survives.
- `MicrosandboxSandbox` refuses to provision unless the SDK's default backend
  is local, and refuses a machine that reports another backend, so ambient
  `MSB_*` configuration cannot move guest work off the host. `backend: "any"`
  opts out.
- `SandboxConformance.check` accepts `provides.interrupt` and
  `provides.ephemeral` claims and `isolation.hostSentinel` and
  `isolation.egressProbe` claims, checked by `interrupts-a-running-command`,
  `releases-ephemeral-state`, `hides-host-paths`, and `refuses-egress`.

### Fixed

- A `MicrosandboxSandbox` command the guest could not start (a missing program
  or working directory) left its streams and `exitCode` pending forever: the
  SDK reports that failure as an `undefined` event, which the provider read as
  an event kind and died on. It now fails with `spawn_error`, and an
  equivalent failure while warming a Nix environment fails the acquire with
  `unavailable`.
- A `MicrosandboxSandbox` removal whose graceful stop fails is retried with
  `force: true` before it is reported, on release and in `reap`.
- A `MicrosandboxSandbox` command whose machine goes away fails its streams
  and `exitCode` with `unavailable` at once instead of waiting for an exit that
  will never be reported.
- `MicrosandboxSandbox` sessions now supply `files`, the native `stat`,
  exclusive creation (`wx`), modes, `chmod`, and `chown` that
  `ContainerSandbox` sessions already had, through the same guest commands.
  Without them the std `write`, `edit`, and `apply_patch` tools, which replace
  a file through an exclusive sibling that keeps the file's mode, failed in a
  microVM with "Could not write". The image needs GNU or BusyBox `stat`,
  `mktemp`, and `ln -T`.

## [1.0.0-rc.0] - 2026-09-01

### Added

- Added `Sandbox`, the provisioned-machine contract: `Provider.acquire` turns a
  session key into one held `Session` with byte-typed file transfer beside the
  same spawn, and three projections derive from it. `commandProvider` projects
  a session onto `RemoteChildProcessSpawner.Provider`, `fileSystem` serves
  Effect's `FileSystem` from a session through native operations and POSIX `sh`
  probes, and `layerHost` holds one machine for a layer's lifetime and provides
  `ChildProcessSpawner`, `FileSystem`, `Path`, and `SandboxHealth` from it.
  `TestSession` is the scripted double.
- Added `SandboxConformance`, the session-level suite, alongside the
  spawner-level `ProviderConformance`. It states the session contract as
  behavior: byte round-trips, absence, parent creation, the default workdir and
  a relative `cwd`, environment and standard-input delivery, standard error,
  reacquisition, and two cross-surface checks that a session serving files from
  anywhere but the machine its processes run on cannot pass. Both suites bound
  every check with `checkTimeout` on the platform timer, so a provider that
  never answers is convicted rather than hanging the suite under a frozen test
  clock.
- Added nine machine providers behind that one contract: `DirectorySandbox`,
  `ContainerSandbox`, `KubernetesSandbox`, `JustBashSandbox`,
  `MicrosandboxSandbox`, `VercelSandbox`, `DaytonaSandbox`, `AwsSandbox`, and
  `CloudflareSandbox`. Each is one `make` returning a `Sandbox.Provider`; the
  vendor surface it drives is a constructor argument, so adding a backend costs
  this package no dependency and no host access. Every provider's options type
  is exported and nameable.
- Added `RemoteOptions.stdin` and `Provider.stdin`. A provider that declares
  the flag receives a command's standard input collected whole and bounded at
  16 MiB; a provider that does not gets the command refused instead of losing
  its input. `ProviderConformance` holds a declaring provider to actually
  delivering the bytes.
- Added `not_found` to `ProviderErrorCode`, so an absent guest path stays
  distinguishable from a broken session at the one seam whose job is to keep
  them apart.
- Added `SandboxSupervision`, a spawner that holds one provider session, probes
  it on an interval, and retires it after `tolerance` consecutive unhealthy
  verdicts, failing everything running in it so a retry policy can land the
  work on a fresh session.
- Added package-owned, authored documentation in `docs/`: API reference,
  concepts, guides, installation, troubleshooting, and limits.

### Fixed

- `sessionSlug`, which every provider derives its machine's name from, now
  carries a 64-bit digest of the whole session key instead of one 32-bit
  multiplicative hash. The old digest's tail was linear, so two keys sharing
  the readable prefix collided whenever their remaining characters satisfied
  one modular sum, and two sessions that collided shared one machine and tore
  it down under each other. The exact output is pinned by golden vectors,
  because changing it orphans anything running under the old names.
- Standard input is counted as it arrives rather than after the producer
  finishes, so an endless or oversized producer is stopped at the bound instead
  of allocating without limit, and the staged input file lives in a
  session-private directory under an unguessable name and is removed by a
  finalizer of the spawn's scope rather than by a `rm` a killed shell never
  reaches.
- `Sandbox.fileSystem` lists with `ls -1A` rather than a bare `ls -A`, which
  columnizes on a pseudo-terminal transport, and installs a session's native
  overrides through the workdir resolver rather than beside it, so an override
  receives the rooted path the constructor promises it.
- `ContainerSandbox`, `KubernetesSandbox`, and `AwsSandbox` apply a caller's
  environment with `env(1)` in front of an absolute shell, instead of a bare
  `sh` a caller's `PATH` override could break or an `export` that aborts on a
  name the session contract accepts.
- Closing a `DirectorySandbox` spawn's scope now signals the whole process tree
  the command started, and a kill that arrives before a guest wrapper has
  recorded its pid leaves a cancellation marker the wrapper honors, so a
  cancellation cannot outrun the command it meant to stop.
- `AwsSandbox` adopts a crash-left task that is still `PENDING`, stops
  duplicates under one key before provisioning, and validates
  `ExecTransport.chunkBytes`, which as the increment of the write loop would
  otherwise spin forever on `0` or silently truncate a file on `NaN`.
- The signal a closing process scope sends is bounded at five seconds.
  Finalizers run uninterruptibly, so a provider whose `kill` never answered
  wedged the fiber closing the scope, and cancellation, layer teardown, and
  `ProviderConformance`'s own deadline with it: losing the check's race closed
  the scope, whose finalizer sent the same signal again. The provider's release
  finalizer sends it once more when it tears the session down, so the bound
  costs a courtesy rather than the guarantee.
- `SandboxSupervision` no longer caches a session that never opened, so a
  provider without `ping` opens a fresh one on the next command instead of
  replaying the first open failure for the life of the layer. Retirement fails
  the in-flight commands and closes the provider scope uninterruptibly before
  reporting, so a reporter that defects or never returns cannot strand a
  waiter, leak the machine, or hold the permit every later command needs.
- `SandboxHealth.probe` no longer logs a failed ping's `ProviderError` as the
  log record's cause. Adapters attach raw vendor errors to `cause`, which can
  quote credentials, request headers, proxies, or response bodies, and the
  standard formatters render that object whole, so any host that raised its
  minimum log level to `Debug` disclosed it; an attached object whose
  properties throw also defected the probe inside the formatter. The record now
  carries only the provider `code` and the `message`, and both the record and
  the `Unhealthy` verdict bound that message at 512 characters with control
  characters collapsed. A host that wants the raw failure taps
  `PingProvider.ping` with `Effect.tapError` and redacts it itself.

### Changed

- `RemoteSandbox` is now `RemoteChildProcessSpawner`, at
  `@smthrs/sandbox/RemoteChildProcessSpawner`. It was always a remote
  implementation of Effect's `ChildProcessSpawner`; it is now named like one,
  next to `NodeChildProcessSpawner`, `BunChildProcessSpawner`, and
  `BrowserChildProcessSpawner`. The identity strings follow the module path:
  the provider tag key is now
  `@smthrs/sandbox/RemoteChildProcessSpawner/Provider` and `ProviderError`'s
  `_tag` is `@smthrs/sandbox/RemoteChildProcessSpawner/ProviderError`. This
  contradicts the "every schema `_tag` is unchanged" note below on purpose: the
  package is pre-release, and a durable id that lies about where its module
  lives is worse than a break nobody has recorded runs against yet. The test
  double follows the module: `TestSandbox` / `TestSandboxProvider` /
  `TestSandboxState` are `TestRemote` / `TestRemoteProvider` /
  `TestRemoteState`. `SandboxHealth` and the package name are unchanged.
- `RemoteChildProcessSpawner`'s divergences from a local spawner — no stdin, no
  signals, no process identity, no pipeline routing between processes, no extra
  file descriptors, no custom shell or detached process — are now stated in the
  module header the way `BrowserChildProcessSpawner` states its own, rather than
  living only in the rejection messages. The header also names the two
  divergences that cannot be reported as a failure at all: `extendEnv` is
  ignored, because the remote session's ambient environment never crosses the
  seam, and `isRunning` turns `false` when a caller observes `exitCode` rather
  than when the remote process ends. `PlatformError.module` is
  `"ChildProcess"`, matching the sibling spawners.
- `RemoteChildProcessSpawner` now adapts a provider onto Effect's
  `ChildProcessSpawner` rather than the deleted `Shell` service. A provider
  hands back a started remote process in the same three pieces a child process
  has — `stdout`, `stderr`, `exitCode` — and `layer` (formerly `layerShell`)
  normalizes provider failures onto `PlatformError`. A remote process ends by
  closing its scope. Standard input and signals were declared unsupported here
  and are supported at rc.0: a provider that declares `stdin` receives the
  bytes and a provider that declares `kill` is asked to deliver the signal,
  while a provider that declares neither still gets the honest refusal rather
  than a silent drop.
- `RemoteChildProcessSpawner.layer` now applies output options and sinks,
  and rejects additional file descriptors, `stdin: "inherit"`, custom shell
  paths, detached processes, and non-default pipeline routing with
  `BadArgument` instead of changing or dropping their semantics. Command
  supplied stdin is rejected the same way for a provider that does not declare
  `stdin`.
- `ProviderError` carries its own closed `ProviderErrorCode` set (`aborted`,
  `timeout`, `unavailable`, `not_found`, `spawn_error`, `unknown`) instead of
  borrowing the shell's.
- The package now depends on `@smthrs/kernel` — for `CommandLine.render` alone —
  instead of `@smthrs/host`.
- Split remote execution and sandbox health into focused model, service,
  adapter, probe, and layer files without changing public imports.

### Added

- Split remote execution and `SandboxHealth` out of `@smthrs/host` into their
  own package. Every schema `_tag` was unchanged by that move: they are durable
  identity, not source location. The rename above is the one deliberate
  exception, taken while the package is pre-release.
