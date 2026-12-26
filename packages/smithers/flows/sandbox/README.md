# @smthrs/sandbox

Release candidate scope, host requirements and compatibility review are defined in the [library support policy](https://github.com/smithersai/smithers/blob/main/RELEASE_SUPPORT.md).

The `effect` peer range is `^4.1.1`. This workspace tests `4.1.1`.
Use one copy of `effect` across the application so services share a runtime.

**Documentation:** https://github.com/smithersai/smithers/tree/main/packages/smithers/flows/sandbox/docs

Provisioned machines, provider-neutral remote process execution, and sandbox
liveness for flows. A provider adapts its SDK session to one of two seams:
`RemoteChildProcessSpawner.Provider`, which can only run a command line, or
`Sandbox.Provider`, which owns a machine's whole lifecycle and its filesystem.
This package derives Effect's host services, two conformance suites, health,
and supervision from those seams, and ships eleven machine providers built on
them.

It implements no isolation of its own. What a sandbox does and does not prevent
differs per provider and is documented at
https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/sandbox/docs/concepts/isolation.md.

```bash
npm install @smthrs/sandbox@next effect
```

## Public API

Every namespace below is also its own import subpath.

| Namespace                   | Import                                      | What it is                                                                    |
| --------------------------- | ------------------------------------------- | ----------------------------------------------------------------------------- |
| `RemoteChildProcessSpawner` | `@smthrs/sandbox/RemoteChildProcessSpawner` | Remote implementation of Effect's `ChildProcessSpawner`.                      |
| `ProviderConformance`       | `@smthrs/sandbox/ProviderConformance`       | The conformance suite a provider implementation must pass.                    |
| `Sandbox`                   | `@smthrs/sandbox/Sandbox`                   | The provisioned-machine contract and its projections.                         |
| `SandboxConformance`        | `@smthrs/sandbox/SandboxConformance`        | The conformance suite a sandbox session provider must pass.                   |
| `SandboxMerge`              | `@smthrs/sandbox/SandboxMerge`              | Lands a session's captured work in a host jj repository as one change.        |
| `DirectorySandbox`          | `@smthrs/sandbox/DirectorySandbox`          | The scratch-directory sandbox provider.                                       |
| `JjWorkspaceSandbox`        | `@smthrs/sandbox/JjWorkspaceSandbox`        | The Jujutsu-workspace sandbox provider, over an injected `Jj` service.        |
| `CommandSandbox`            | `@smthrs/sandbox/CommandSandbox`            | The argv-prefix sandbox provider, over `ssh`, `docker exec`, or this machine. |
| `ContainerSandbox`          | `@smthrs/sandbox/ContainerSandbox`          | The container-lifecycle provider, and sessions over containers others run.    |
| `KubernetesSandbox`         | `@smthrs/sandbox/KubernetesSandbox`         | The Pod-per-session sandbox provider, over `kubectl`.                         |
| `JustBashSandbox`           | `@smthrs/sandbox/JustBashSandbox`           | The in-process interpreter sandbox provider, for hosts that cannot spawn.     |
| `MicrosandboxSandbox`       | `@smthrs/sandbox/MicrosandboxSandbox`       | The Microsandbox microVM provider.                                            |
| `VercelSandbox`             | `@smthrs/sandbox/VercelSandbox`             | The Vercel Sandbox provider.                                                  |
| `DaytonaSandbox`            | `@smthrs/sandbox/DaytonaSandbox`            | The Daytona sandbox provider.                                                 |
| `AwsSandbox`                | `@smthrs/sandbox/AwsSandbox`                | The AWS ECS task provider.                                                    |
| `CloudflareSandbox`         | `@smthrs/sandbox/CloudflareSandbox`         | The Cloudflare Durable Object provider.                                       |
| `HttpSandbox`               | `@smthrs/sandbox/HttpSandbox`               | The provider for machines held behind an HTTP service, and that service.      |
| `SandboxHealth`             | `@smthrs/sandbox/SandboxHealth`             | Sandbox health-check contracts.                                               |
| `SandboxSupervision`        | `@smthrs/sandbox/SandboxSupervision`        | Heartbeat supervision over a remote sandbox session.                          |
| `SandboxTools`              | `@smthrs/sandbox/SandboxTools`              | Typed tools on a working copy: run, read, write, list, git status and diff.   |
| `NamedWorkspace`            | `@smthrs/sandbox/NamedWorkspace`            | Persistent editable views of a trusted local repository.                      |
| `SandboxCommand`            | `@smthrs/sandbox/SandboxCommand`            | A command as durable external work: start once, probe, collect, cancel.       |

For a `SandboxCommand` job, provide `job.toLayer(SandboxCommand.operations(reach))`.
If the host resolves flows by tag, register all four declarations in
`job.hostFlows`. See [Run a long command](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/sandbox/docs/guides/run-a-long-command.md#reach-the-box).

Acquisition looks up an existing legacy session name before creating a SHA-256
name. Existing ownership and configuration checks still apply. Vercel uses its
native `Sandbox.get({ name, resume: false })`; only `APIError.response.status`
404 establishes absence. Minimal injected Vercel adapters may omit `get` and
use fresh SHA-256 acquisition. Cloudflare hosts supply the optional noncreating
`findSandbox` hook for legacy recovery without recorded handles; without it,
fresh acquisition uses the SHA-256 name. Recorded legacy handles remain valid.
Retained jobs check the legacy admission's full key before reusing its fence.

Cloudflare process handles must implement `kill()`. Commands use process handles,
including `execution: "exec"`, so cancelling a command stops it while preserving
its sandbox and sibling commands. An adapter may opt into direct ephemeral exec
with `execSupportsCancellation: true` only when exec stops the remote command on
in-flight abort; the stock vendor SDK does not. Both paths pass an abort signal;
a process handle delivered after cancellation is also stopped. The library
catalog entry used here is `@smthrs/sandbox`.

`DirectorySandbox` requires `sh` on `PATH`, including on Windows.

Opening a provider is scoped, so interruption closes the layer scope and runs
the provider's cancellation finalizer. No `AbortSignal` crosses this seam.
`Provider.kill` and `Provider.ping` are optional: a provider that implements
them can stop one command without tearing down its session and can be
supervised, and a provider that omits them keeps the narrower contract.
Standard input is not optional. A provider that declares `stdin: true` receives
a command's input collected whole; a provider that does not is handed an
input-fed command's refusal instead, so the bytes are never silently dropped.
Additional file descriptors, `stdin: "inherit"`, custom shell paths, detached
processes, non-default pipeline routing, and later-stage `cwd` or `env` overrides that differ from the first stage fail with a `BadArgument`
`PlatformError`, because the provider contract cannot preserve their semantics.
Output `pipe`, `ignore`, and `inherit` options and output sinks are
honored by the adapter.

The package is browser-bundleable: it adapts a provider a caller hands it and
owns no host access of its own.

```ts
import { RemoteChildProcessSpawner } from "@smthrs/sandbox"
import { Effect } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"

const provider = RemoteChildProcessSpawner.TestRemote.make({
  scripts: { "echo hi": { stdout: "hi" } }
})

const program = Effect.gen(function*() {
  const spawner = yield* ChildProcessSpawner
  return yield* spawner.string(ChildProcess.make("echo", ["hi"]))
}).pipe(Effect.provide(RemoteChildProcessSpawner.layer(provider)))

Effect.runPromise(program)
```

A `Sandbox.Provider` goes further: `acquire` hands back one held machine with
byte-typed file transfer beside the same spawn, and `Sandbox.layerHost` places
`ChildProcessSpawner`, `FileSystem`, `Path`, and `SandboxHealth` on it, which
is the host surface an agent's standard tools consume.

```ts
import { ContainerSandbox, Sandbox } from "@smthrs/sandbox"

const provider = ContainerSandbox.make({ spawner, image: "node:22" })
const session = "run:01J..."
const host = Sandbox.layerHost(provider, { session })
```

`ContainerSandbox` passes `--network none` when `network` is omitted. Set an
engine network mode explicitly to opt into egress.

Container images must provide Linux GNU or BusyBox utilities, including
`stat -c`, `mktemp -d`, and `ln -T`. The native filesystem exposes real modes
and ownership, and supports exclusive `wx` writes through a completed sibling
file and an atomic hard link. Existing files, symlinks, directories, and FIFOs
are never overwritten by an exclusive write. Ordinary writes support `w`
without an explicit mode; other flags are refused.

The Linux sessions (`ContainerSandbox`, `ContainerSandbox.existing`,
`MicrosandboxSandbox`, and `CommandSandbox` on a Linux machine) also carry
`@smthrs/std`'s batched file calls, so the standard file flows cost one round
trip for `read` and `ls` and two for `edit`, `write`, and `apply_patch`. A
commit compares each file's version, a checksum among them, with the one its
snapshot saw and refuses the batch if any changed. It then renames each staged
file into place with the mode and owner of the file it replaces. The guest also
needs `readlink -f`, `head -c`, `cksum`, `base64`, `mv -T`, and `find -L`.

`Sandbox.run` holds one machine for one unit of work and returns the body's
result with the `Work` its checkout gained, a git diff from a base the host can
fetch. The durable `SandboxMerge.Apply` action (`layerApply`) lands that work in a host jj repository as one
change, recording conflicts the way `jj rebase` does. See
[Return work from a sandbox](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/sandbox/docs/guides/return-work-from-a-sandbox.md).

A provider that can be pinged can also be supervised. `SandboxSupervision`
probes the open session on a cadence and retires it when the probe says it is
dead, so the commands running in it fail instead of waiting forever and a
retry policy lands the work on a fresh session. Project the lifecycle provider
onto the command-provider contract and declare the container session's capabilities:

```ts
import { SandboxSupervision } from "@smthrs/sandbox"

const commandProvider = Sandbox.commandProvider(provider, {
  session,
  provides: { ping: true, kill: true }
})
const supervised = SandboxSupervision.layer(commandProvider, {
  interval: "10 seconds",
  tolerance: 2
})
```

A provider proves its adapter with `ProviderConformance.check` or, for a
lifecycle provider, `SandboxConformance.check`. Both run the contract as
behavior through the real adapter layer and report every check that did not
hold. `signals-a-running-command` watches the process rather than the call: a
`kill` that answers success and leaves the command running satisfies the type
and leaks a process for every cancelled action, so the check waits
`Commands.stopsWithin` for the command to stop and names it when it does not.
When `Commands.survivor` is supplied, exit `0` reports surviving work and exit `1`
proves it is gone. Any other exit reports the kill as unproven, including `127`
when the default POSIX probe's `pgrep` is missing.

`DirectorySandbox` requires a lifecycle-backed contained spawner, such as
`NodeHost.layerContained()` provided with a `ProcessLedger`. It refuses raw or
deadline-only spawners before creating a workspace. Explicit kill and every
spawn-scope close delegate to the contained handle; an observed target exit
does not skip cleanup, and cleanup failure fails release.

`DirectorySandbox` starts local children with a replacement environment. The
host contributes only `PATH`, `HOME`, `USER`, `LANG`, `LC_*`, `TERM`, `TMPDIR`,
and `SHELL`; `Session.spawn` adds the names its caller explicitly declares.
Ambient credentials and other unrelated host variables do not enter the
directory-backed session. This narrows credential exposure, but it does not
turn a host directory into a filesystem, user, or network security boundary.

## Limits

See [Limits](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/sandbox/docs/limits.md) for operation bounds,
buffering, and provider-specific byte fidelity.

See the [API reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/sandbox/docs/api.md) and the
[kernel reference](https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/kernel/docs/api.md).

`SandboxMerge.Apply` pins a full commit target and stable application key. Its
engine retries confirmed shared Git contention, releasing the repository fence
between attempts. Custom conflict strategies run as separate actions. The raw
`SandboxMerge.apply` effect makes one attempt without retries.

`SandboxTools.Status` accepts an optional immutable 40-character `base` SHA. With a base, status compares the complete working tree (local commits and pending tracked/untracked files) with that tree, without changing the checkout or its index. Renames are reported as deletion/addition pairs. Oversized status output fails rather than returning a partial change.

### Command receipt identities

Command call IDs are encoded injectively as UTF-16 code units; `/`, `_`, percent, Unicode and long IDs have distinct
fences. Interior path components end in `+`, so no fence is another call's parent; dot-only components are encoded.
A relative `callsDirectory` is refused. New run fences store the exact identity before execution. A pre-upgrade run fence without identity metadata
is ambiguous and returns `ToolLost`; it is never executed again and never reported as another call's success.
The old files remain available for inspection. Single-component async command names retain their existing safe-name paths. Recorded long fences remain readable
and are reused instead of starting a second command.
