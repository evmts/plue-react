/**
 * Provisioned machines, provider-neutral remote process execution, and sandbox
 * liveness.
 *
 * Modules are re-exported as namespaces, the way `effect`'s own index does it,
 * so each keeps its `make` / `makeNoop` / `layerNoop` trio without colliding
 * with its neighbour.
 *
 * The package is **platform-neutral and browser-bundleable**: it adapts a
 * provider a caller hands it onto Effect's `ChildProcessSpawner` contract and
 * owns no host access of its own. `packages/repo-targets/browser/browser-check.mjs` at the repository
 * root pins that property. Every provider below obeys it the same way: a
 * vendor SDK arrives as an injected structural slice and a CLI arrives as an
 * injected spawner, so adding a backend costs this package no dependency and
 * no host access.
 *
 * @since 0.1.0
 */

/** Remote implementation of Effect's `ChildProcessSpawner`. */
export * as RemoteChildProcessSpawner from "./RemoteChildProcessSpawner/index.ts"

/** The conformance suite a provider implementation must pass. */
export * as ProviderConformance from "./ProviderConformance/index.ts"

/** The wire protocol between a browser terminal and the host that attaches it to a sandbox shell. */
export * as TerminalProtocol from "./TerminalProtocol/index.ts"

/** The provisioned-machine contract and its projections. */
export * as Sandbox from "./Sandbox/index.ts"

/** Typed tools on a sandbox's working copy: run a command, read, write and list files, git status and diff. */
export * as SandboxTools from "./SandboxTools/index.ts"

/** A sandbox command as durable external work: start once, park between probes, collect, cancel. */
export * as SandboxCommand from "./SandboxCommand/index.ts"

/** A CI job: one machine, the commit checked out, its steps run in order, and an outcome. */
export * as CiJob from "./CiJob/index.ts"

/** Lands a session's captured work in a host jj repository. */
export * as SandboxMerge from "./SandboxMerge/index.ts"

/** The conformance suite a sandbox session provider must pass. */
export * as SandboxConformance from "./SandboxConformance/index.ts"

/** The scratch-directory sandbox provider. */
export * as DirectorySandbox from "./DirectorySandbox/index.ts"

/** The Jujutsu-workspace sandbox provider. */
export * as JjWorkspaceSandbox from "./JjWorkspaceSandbox/index.ts"

/** The container-lifecycle sandbox provider, over a Docker-compatible CLI. */
export * as ContainerSandbox from "./ContainerSandbox/index.ts"

/** The argv-prefix sandbox provider, over `ssh`, `docker exec`, or this machine. */
export * as CommandSandbox from "./CommandSandbox/index.ts"

/** The Pod-per-session sandbox provider, over `kubectl`. */
export * as KubernetesSandbox from "./KubernetesSandbox/index.ts"

/** The in-process interpreter sandbox provider, for hosts that cannot spawn. */
export * as JustBashSandbox from "./JustBashSandbox/index.ts"

/** The Microsandbox microVM provider. */
export * as MicrosandboxSandbox from "./MicrosandboxSandbox/index.ts"

/** The Vercel Sandbox provider. */
export * as VercelSandbox from "./VercelSandbox/index.ts"

/** The Daytona sandbox provider. */
export * as DaytonaSandbox from "./DaytonaSandbox/index.ts"

/** The AWS ECS task provider. */
export * as AwsSandbox from "./AwsSandbox/index.ts"

/** The Cloudflare Durable Object provider. */
export * as CloudflareSandbox from "./CloudflareSandbox/index.ts"

/** The provider that reaches machines held by an HTTP service, and the handler that service mounts. */
export * as HttpSandbox from "./HttpSandbox/index.ts"

/** The machines a workspace declares, which a host offers a flow's actions by name. */
export * as Remotes from "./Remotes/index.ts"

/** Sandbox health-check contracts. */
export * as SandboxHealth from "./SandboxHealth/index.ts"

/** Heartbeat supervision over a remote sandbox session. */
export * as SandboxSupervision from "./SandboxSupervision/index.ts"

/** Platform-neutral SFS Copy-on-Write workspace service contract. */
export * as SfsWorkspace from "./SfsWorkspace/index.ts"

/** SFS Copy-on-Write sandbox provider for subagents and isolated workspaces. */
export * as SfsWorkspaceSandbox from "./SfsWorkspaceSandbox/index.ts"

/** Persistent, named views of a trusted local repository. */
export * as NamedWorkspace from "./NamedWorkspace.ts"
