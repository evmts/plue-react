# CI on Smithers

A repository's checks run on Smithers' machines, as durable flows, never on GitHub Actions (ruling FLOW-8; [the CI/CD parity proposal](../proposals/ci-cd-parity.md)). This page covers the spine: a push or a pull request starts a repository's own flow, planned in a QuickJS realm, whose jobs each run on their own machine, and the result shows on the commit as the check `smithers/<flow>`.

```
FlowExecution DO                                   SandboxObject DO + container (kind "job")
 ci/job { target, job } ─ ci/job/Checkout ──────────▶ wake: git fetch --depth 1 origin <sha>; detached checkout
                        ─ ci/job/Step × n ──────────▶ sh -c <step> as the `ci` user, once per (run, job, step)
                        ─ ci/job/Release ───────────▶ sleep now
 settles { outcome, steps }                          egress: the package registries; nothing else
```

## Target dependencies

In `PACKAGE.ts`, provide prerequisites to the check that needs them with
`S.Vitest({}).provide(pnpmInstall)`. To share the same install across checks,
use `S.Target.mergeAll({ test, lint }).provide(pnpmInstall)` and spread the
result into the package target map. See [Dependencies](../../../../packages/smithers/build/docs/concepts/dependencies.md).

## Jobs

`ci/job` is `@smthrs/sandbox`'s `CiJob` ([its API](../../../../packages/smithers/flows/sandbox/docs/api.md#cijob)): a child flow that reserves one machine for one job, checks out exactly the commit, runs each step in order and settles an outcome value, never a failure.

| Outcome | When |
|---|---|
| `passed` | the checkout is exactly `target.sha` and every step exited 0 within its time |
| `failed` | the machine has another commit; a step exited non-zero, ran past its time (600 s at most) or was lost; or the machine never answered within 30 minutes of retries, which the result shows as one `machine` step |
| `skipped` | a step after the one that failed: never run |
| `cancelled` | the run was stopped |

- **One machine per job.** `worker/flows/CiJobMachine.vibe` names it `job-<digest of job:<run>:<job>>`: a branch machine of `kind: "job"` (`worker/BranchSandboxes.vibe`) from the branch sandbox's image, which pins Node 26.5.0, pnpm 11.25.0 and git (`infra/sandbox/Dockerfile`). Two jobs of a run, and the same job of two runs, never share one. There is no separate job container class: the image and the object are the branch sandbox's.
- **Exactly the commit.** The machine's wake fetches the one commit by its id from GitHub and checks it out detached (`worker/branch/Checkout.ts`), finishing a checkout a stopped machine left half done, so a pull request's head from a fork, which is no branch of the repository, checks out the same way. `ci/job/Checkout` reads `HEAD` back and runs no step unless it is `target.sha`.
- **Commands only in the box.** A step is a `sh -c` command run by the sandbox tools' `run` (`@smthrs/sandbox`'s `SandboxTools`), as the box's `ci` user, never a person's. The Worker runs none.
- **Registries only.** A job's box reaches the package registries (npm, PyPI, crates.io, Go's proxy, GitHub's releases, dprint's plugins) and nothing else, and holds no secret ([where checks run](pulls.md#where-checks-run), `worker/branch/RegistryEgress.vibe`).
- **At most once.** Each step is its own durable action; its tool call id is the version 5 UUID of `<run>:<job>:step:<index>`, so a step the machine started and lost settles `failed` with exit code `-1` and never runs twice.
- **Released when done.** `ci/job/Release` stops whatever the job's steps left running (a server or a watcher started in the background) and puts the machine to sleep at once rather than waiting for its keep-alive. A job whose machine never answered is released too.

### Needs and machines

A job may name the jobs it needs and the machine it runs on: `CiJob.make("coverage", { steps, needs: ["shard-1", "shard-2"], machine: "gate" })`. `@smthrs/sandbox`'s `ci/graph` (`CiJob.Graph`) runs a flow's jobs on one target in waves:

```
ci/graph { target, jobs }
  check before anything runs: unique names; each need names a job declared earlier; 1 to 32 jobs
  wave 1: every job with no needs, at once ─────────────── ci/job × n
  wave 2: every job whose needs are all in wave 1 ──────── ci/job, or skipped when a need didn't pass
  …
settles { job0: Result, job1: Result, … }   keyed by position; never fails
```

- **Waves.** A job's wave is one past its latest need's; a wave starts when the one before it has settled.
- **A need that didn't pass skips.** A job whose need failed, was cancelled or was skipped settles `skipped` with no steps and no machine, so a skip carries down the graph. A skipped job hasn't passed: the flow fails and its status names it (`Failed: build, test`).
- **Machines by name.** `machine` is a name the deployment declared, never an image or an instance type; absent, the job runs on the default job machine. `worker/flows/CiJobMachine.vibe` carries it onto the job's `SandboxBranch` as `machine`. The deployment routes each name to its container class; until it does, every job runs on the default ([decision 0145](../decisions/0145-gates-on-cloudflare-job-machines.md)).

A CI job starts only from a repository's flow; no route starts one by name ([no remote door](remote-flows.md#no-remote-door)).

## Machines

A deployment declares job machines beside its default one ([decision 0145](../decisions/0145-gates-on-cloudflare-job-machines.md) (c)). Each is its own container class, with its own image and instance type, and its own Durable Object class with the same implementation as `SandboxObject` (`worker/BranchSandboxes.vibe`). A branch names one in `SandboxBranch.machine`; without one it runs on the default machine.

| Machine | Container class | Durable Object | Image | Instance type | Declared when |
|---|---|---|---|---|---|
| default | `BranchSandbox` | `SandboxObject` | built from `infra/sandbox/Dockerfile` | `SANDBOX_INSTANCE` (`standard-1`) | always |
| `gate` | `GateMachine` (`infra/GateMachine.ts`) | `GateObject` | `GATE_IMAGE`, a prebuilt registry reference by digest | `GATE_INSTANCE` (`standard-4`) | `GATE_IMAGE` is set |

```
Machines.tool / commands ─┐                         machine absent ─▶ SandboxObject namespace
sandbox/Keep { machine } ─┼─ routed by machine name ─▶ "gate"        ─▶ GateObject namespace (with GATE_IMAGE)
box request (props)      ─┘                         anything else  ─▶ SandboxUnavailable "undeclared"; nothing wakes
```

- **Routing.** `Machines.tool`, `Machines.commands` and `Machines.sleepIfIdle` go to the namespace of the branch's machine (`worker/branch/Machines.vibe` `routed`). The generation a call ran on starts its `sandbox/Keep` with the machine in its payload, so the keep asks the same object. A box's own requests reach ChatApi with `props` naming its object and its machine (`sandboxMachine`), and ChatApi hands each back to that namespace (`answerBox`).
- **Undeclared names.** A branch whose machine the deployment didn't declare wakes nothing: each call fails `SandboxUnavailable` with reason `undeclared` and logs `sandbox.machine`. `JobMachines.declared` (`worker/branch/JobMachines.vibe`) answers the declared names, `["gate"]` or `[]`, for the plan-time check that refuses an unknown name before a job runs.
- **Pricing.** Each machine records the instance type it starts on in the sandbox ledger, so its awake time is priced at that type ([sandbox budgets](sandbox-budgets.md)).
- **Off by default.** A deployment without `GATE_IMAGE` declares no `GateMachine`, `GateObject` or artifacts bucket, and production is unchanged until the gate is turned on.

### Optional Boat compute

Cloudflare remains the default for every job. An operator can opt one reviewed public job into Boat in
the `ChatApi` Worker's `FlowExecution` host ([decision 0181](../decisions/0181-ci-compute-placement.md)).
Repository configuration, commands and GitHub checks stay the same.

1. Review the full commit, job, scripts and dependencies. Only `smithersai/smithers` or `smithersai/vibelang`
   at `refs/heads/main` with the default machine qualify. Choose a standalone job compatible with Boat's Linux
   tools. Exclude private code, secrets, artifact transfers, named images and any Eliza or elizaOS code or dependency.
   Pull request heads, forks and every other repository keep their Cloudflare machines.
2. Check [network controls](https://docs.boat.dev/network-policy) on the deployment's Boat account. A trial
   without those controls cannot run this integration. Bind a scoped server secret `CI_COMPUTE_API_KEY` with
   [actions](https://docs.boat.dev/api-keys/scopes) `sandbox.create`, `sandbox.read`, `sandbox.delete-own`,
   `network.write` and `exec`. No key goes into the checkout.
3. Set `CI_COMPUTE_PROVIDER=boat` and `CI_COMPUTE_PIN` to the lowercase SHA-256 hex digest produced by
   `computePin(target, job)` in `worker/flows/CiJobIdentity.ts`. The input is UTF-8
   `JSON.stringify([repo, sha, ref, job.name, null, job.steps.map(s => [s.name, s.run, s.timeoutSeconds ?? null])])`.
   Compute it independently from the reviewed plan. A new commit, different inputs or a changed command requires
   a new approval. Removing the pin stops new placements. Keep the key bound until active jobs finish.

The [Boat v1 API](https://docs.boat.dev/api/v1) gets an idempotent request for one private, snapshot-free
machine with `noEnv`, inbound access limited to Boat and the registry host allowlist. The host checks enforcement
before checkout and each command. It fetches the exact commit anonymously, runs steps as an unprivileged
`ci` user, and requests deletion at release or cancellation. Auto-stop covers the declared step timeouts plus
three minutes for setup. Smithers reserves the budget slot before dispatch. If the create response is lost,
settlement looks up the exact job label and retains the slot until deletion is accepted or the reservation expires.
Capacity and readiness use the existing durable retries. A refused policy or ambiguous
command response cannot move a running job to another machine.

The existing deployment-funded budget ledger counts the slot as `boat`. Its operational spend estimate uses
the ledger's conservative unknown-instance rate, independent of Boat's invoice. The Worker emits `ci.compute`
and `smithers_ci_compute_calls` by operation and outcome without commands, output or credentials.
`worker/flows/CiCompute.test.ts` drives the durable interpreter and Postgres against scripted HTTP responses
to avoid allocating paid machines. Live verification requires an authorized account with network controls.

## Artifacts

A job box reads and writes its run's artifacts at `http://artifacts.smithers.internal/<name>` ([decision 0145](../decisions/0145-gates-on-cloudflare-job-machines.md#artifacts)). The host is an intercept, like the forge proxy's; the box's own object answers it (`worker/branch/Artifacts.vibe`) from the `CiArtifacts` R2 bucket (`infra/GateMachine.ts`), declared with the gate machine. No credential enters the box.

| Request | Answer |
|---|---|
| `PUT /<name>` with `Content-Length` up to 512 MiB | 201: stored at `ci/<scope>/<name>`, replacing what was there |
| `GET /<name>` | 200 with the bytes, streamed; 404 when absent |
| any request from a box with no scope | 403 |
| a name not matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$` | 400 |
| another method | 405 |
| `PUT` without `Content-Length` | 411 |
| `PUT` over 512 MiB | 413 |
| the bucket fails | 502 |

- **Scope.** The scope is `SandboxBranch.artifacts`, which `worker/flows/CiJobMachine.vibe` `machineOf` sets to a digest of `run:<run>`. Every job of a run shares it; the scope comes from the object's own branch, never the request, so no box can name another run's.
- **Exact length.** The body is piped through workerd's `FixedLengthStream` of the declared length, so a body longer or shorter than it said fails the write.
- **Expiry.** The bucket deletes each object 7 days after it was written.
- **Only the gate's boxes.** The default machine registers no artifacts intercept: its boxes reach that host only as any other host, through the registry egress, which refuses it.

A signed-in repository Member can download a run artifact from `GET /api/repos/<owner>/<name>/artifacts/<execution>/<name>`. For Smithers-Ops, access requires a configured deployment admin acting in person. Hidden and missing artifacts return the same `404`.

## Repository flows

A repository declares its CI with one `Flow.make` whose body returns the flow's jobs. Smithers checks `.smithers/workflows/<flow>.vibe`, `.smithers/workflows/<flow>.ts`, then `.smithers/flows/<flow>/flow.ts` at the selected commit. If `.smithers/workflows` exists as a file, lookup fails before trying the legacy path. The Worker's QuickJS planner accepts TypeScript-compatible source in these files. It type-checks against the real SDK; the realm reads only its tag and its body (e2e/fixtures/ci-repo is one).

```ts
// .smithers/flows/ci/flow.ts
import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import { CiJob } from "@smthrs/sandbox"
import { Schema } from "effect"

const versions = CiJob.make("versions", { steps: [{ name: "node", run: "node --version" }] })
const lint = CiJob.make("lint", { steps: [{ name: "install", run: "pnpm install --frozen-lockfile" }, { name: "lint", run: "pnpm lint" }] })

export default Flow.make("ci", {
  payload: { run: Schema.String, repo: Schema.String, sha: Schema.String, ref: Schema.String, event: Schema.String },
  success: Schema.Struct({ versions: CiJob.Result, lint: CiJob.Result }),
  body: (run) => Node.all({ versions: versions.call(run), lint: lint.call(run) }),
})
```

```
FlowExecution DO
 repo/Run { run, repo, flow, sha, ref, event, secrets }
   repo/Plan ── GET contents/<workflow path>?ref=<sha> (App, Contents: read)
             └─ QuickJS realm: sucrase strips types; Flow.make, Node.all, CiJob.make as data ─▶ { jobs }
   repo/Jobs (child) ─ repo/Pending ─▶ smithers/<flow> pending
                     ─ ci/graph (child) ─ ci/job × n, in waves by needs (one machine each)
                     ─ repo/Report ─▶ smithers/<flow> success | failure (App, Commit statuses)
```

- **The realm plans; the machines run.** `worker/ci/Realm.vibe` evaluates `flow.ts` in a fresh QuickJS runtime with 8 MiB of memory, a 128 KiB stack and a step budget, against four modules: `@smthrs/flow` (`Flow.make`), `@smthrs/plan` (`Node.all`), `@smthrs/sandbox` (`CiJob.make(name, { steps, machine?, needs? }).call()`) and `effect` (`Schema`, inert but for what a form reads of a field). The body is called once with `{ run, repo, sha, ref, event }`, and, for a run by hand, the person's inputs beside them; a run's own field always wins over an input of the same name. Any other import, a relative one included, is refused, and the plan is checked as `CiJob.Jobs` outside the realm: valid jobs, unique names, each need declared before its job. The Worker and the engine never evaluate the repository's code, and no command runs anywhere but a job's machine.
- **Exactly the commit.** `repo/Plan` reads `flow.ts` at the run's commit, and each job checks out that commit; nothing the flow returns can change the commit or the repository, and a job's `machine` only picks among the machines the deployment declared.
- **One status per flow.** `repo/Jobs` reports `smithers/<flow>` pending as its jobs start (best effort), then success when every job passed, else failure naming the failed jobs (`Failed: lint`). A flow that can't be planned runs no job and reports failure with the reason: `Couldn't run the flow (not_found)`, `(import)`, `(syntax)`, `(limit)`, `(invalid_plan)`, `(tag)`, `(too_large)`, `(evaluation)`, `(unreadable)`, or `(machine)` when a job names a machine the deployment didn't declare ([machines](#machines)).
- **Inputs, without running the body.** `Realm.describe` reads a flow's inputs as JSON Schema: each field of its `payload` literal beyond `run`, `repo`, `sha`, `ref` and `event`, typed `string`, `number`, `integer` or `boolean`, with `enum` from `Schema.Literal(s)` and `title`, `description` and `default` from `annotate`; required unless optional or defaulted. A field no form can fill, a payload declared as one `Schema.Struct`, or more than 32 inputs is refused `inputs`.
- **Retry failed runs the failed jobs.** A `RunRequest` with `only` plans the same commit and keeps only the named jobs; a need on a job it doesn't run again passed before, so it is dropped. Naming none the flow has runs nothing (`invalid_plan`).
- **A run whose jobs failed reads Failed.** `repo/Run` never fails, so the engine completes it either way; its row settles `failed` when its result reports `state: "failure"` (`RepoFlow.reportedFailure`).
- **The flow's tag is its name.** Each entry point for `ci` must declare `Flow.make("ci", …)`.
- **Retries.** GitHub's or Postgres' outages are retried, 1 s doubling to a minute, for 30 minutes (the report: until GitHub takes it). A refusal (no Contents or Commit statuses permission, the App not installed) is recorded once and never retried; the jobs still run.

Not yet: a repository flow imports nothing but the four modules (no shared `../_ci/target.ts`); `Node.all` is the only combinator, and order between jobs is `needs` only. Runs are listed, started by hand (`manual` triggers), retried, and watched on the [repository’s Actions page](actions.md), with Stop.

## Triggers

```
GitHub ──push / pull_request──▶ POST /api/github/webhook (REPO_FLOWS on): verify, start triggers/Dispatch once per delivery (triggers/dispatch:<delivery>)
triggers/Dispatch { delivery, repo, defaultBranch, event, ref, branch, tag, action, sha, trusted }
  triggers/Match ── GET contents/.smithers/factory.json?ref=<default branch> (App, Contents: read)
                 └─ matching trigger rows whose workflow entry point is on the default branch
  triggers/Start ── repo/Run under <flow>:<delivery>, at the event's commit
```

A repository says when its flows run in its plugin manifest, `.smithers/factory.json` on its default branch (ruling FLOW-10; decision 0017's `Plugin.Manifest`). A flow file never says when it runs.

```json
{
  "apiVersion": 1,
  "id": "repository",
  "contributes": {
    "triggers": [
      { "on": "github.push", "flow": "ci", "branches": ["main"] },
      { "on": "github.pull_request", "flow": "ci" }
    ]
  }
}
```

| Row | Matches |
|---|---|
| `on: "github.push"` | a push to a branch: every branch, or the `branches` globs; a tag only when `tags` names it; a trigger with only `tags` runs on no branch. A deleted ref never runs, nor a push that doesn't name its ref and both commits: `GitHub.Payload.pushSource` (`@smthrs/integrations`) admits a push, here and in the `smthrs` host's repository flows alike |
| `on: "github.pull_request"` | `opened`, `synchronize` and `reopened`, or the `actions` it names; against every base branch, or the `branches` globs |
| `on: "manual"` | no event: the flows a person may run by hand (`Triggers.manualFlows`), each once, with its `title` |
| `on: "cron"` | no event: a schedule ([Schedules](#schedules)) |
| `branches`, `tags` | globs: `*` is any run of characters but `/`, `**` any run at all; matched without regular expressions, so no pattern backtracks |

- **The default branch decides.** Triggers and flows are read from the default branch when the event arrives, so a branch or a pull request can't add a trigger to itself; a flow is active once a person merges its `flow.ts`. The run then plans `flow.ts` at the event's commit (a pull request's head).
- **Every installed repository.** A push or a pull request of any repository the App is installed on dispatches, not only the deployment's `GITHUB_REPOSITORY`.
- **Once per delivery.** The dispatch is `triggers/dispatch:<delivery>` and each run `<flow>:<delivery>` (a flow's name has no slash, so the two never meet), so a delivery GitHub sends again changes nothing.
- **Unreadable is not an outage.** A manifest or a `flow.ts` GitHub refuses, or won't give as text (a directory, over 1 MB, not UTF-8), is read as absent at once; only an outage is retried. One unreadable flow never holds back the others.
- **Secrets.** A fork's pull request, or one whose author is below Member (`author_association` not `OWNER`, `MEMBER` or `COLLABORATOR`), runs with `secrets: false`. Jobs get no secrets yet in any case ([job secrets](../work/ci-parity-job-secrets.md)).
- **Off unless `REPO_FLOWS=true`.** Custom automatic flows require `REPO_FLOWS_REPOSITORIES` and App access. [Generated hosted CI](#generated-hosted-ci) has a separate, default-off admission policy.
- Not yet: `trust: "base"` (`pull_request_target`), issues, comments, labels and reviews as triggers; `concurrency`; path filters; a binding's `input`, `concurrency` and `report` (flows-as-code-api.md §5.7). A `FACTORY.ts` writes these rows with `S.Factory({ triggers })` and `@smthrs/triggers`' `Trigger.bind` and `On`, which project to this JSON with `apiVersion: 1`; smithersai/smithers' own binds `gate` to pushes to `main` and `gate/**` and to every pull request. A `factory.json` that binds nothing has no `apiVersion` and starts nothing.

### Generated hosted CI

`smithers-ci setup --check` and `setup --hosted --check` show the target source
and list tracked Actions jobs outside setup. Both paths leave existing workflows
in place. Keep them required while checking coverage. The [CLI reference](../../../../packages/ci/docs/reference/cli.md)
describes the separate workflow importer.

For a repository with a typed factory, keep the existing declaration.
Add `hostedCi: 1` to `S.Factory` and bind `ci` from `.smithers/workflows/ci.ts`
to pushes or pull requests. The factory projection checks the file path
and event before writing the opt-in. Regenerate the projection and target
index. The [Smithers workspace](../../../../.smithers/FACTORY.ts) limits
pushes to main and also checks pull requests. Its [generated workflow](../../../../.smithers/workflows/ci.ts)
partitions the workspace graph across eight default job machines.

Verify the commit SHA, all shard outcomes and the final `smithers/ci` status
on both event types before retiring overlapping jobs. A received webhook
can still be refused by admission. The hosted Linux graph alone gives no
evidence about the native macOS and Windows suites or publishing.

Run `smithers-ci setup --hosted` in the checkout, install the Smithers GitHub App and merge the generated files to the default branch. Existing Smithers workspaces receive `.smithers/factory.json` and `.smithers/workflows/ci.ts`. Plain JavaScript projects also receive `.smithers/WORKSPACE.smithers` for local reproduction. The manifest opts into hosted CI with `hostedCi: 1`. The workflow gives each distinct root `test`, `lint`, `typecheck` or `build` script its own job machine. For a Smithers workspace, setup chooses between two and eight machines based on the tracked package count. Each runs its share of `smthrs ci //...` plus dependencies from the same SHA. New labels enter that partition automatically. Rerun setup for review when the manager, script names or desired partition changes.

Operators enable this path with `REPO_FLOWS=true`, explicit repository invitations in `REPO_FLOWS_HOSTED_CI_REPOSITORIES` and `REPO_FLOWS_HOSTED_CI_PER_HOUR` from 1 to 60. The latter defaults to zero. The hourly limit applies both to each repository and across all repositories of one installation. Each installation can have four runs marked `working` at once, with up to eight machines per run. Pending launches and runs awaiting settlement count against that cap. The deployment-wide [sandbox budget](sandbox-budgets.md) also applies to every machine wake. The host serializes reservation per installation while it checks capacity and commits the run with a private pending launch. It contacts the execution object only after commit. Pushes and pull requests for the same repository and SHA share one `hosted:ci:<digest>` execution and one quota slot. A full quota records `limited` and starts no run. Review `ci.start` if a commit has no status.

For a limited rollout, leave the global quota at zero, set `REPO_FLOWS_HOSTED_CI_SCOPED_PER_HOUR` to 1 through 60 and set `REPO_FLOWS_HOSTED_CI_REPOSITORIES` to the exact comma-separated owner/repository names that may use generated CI. Names are case-insensitive. An empty list or a list containing only invalid names admits none. A positive quota with no valid invitations logs `ci.hosted.no_invited_repositories` at startup. A positive scoped quota takes precedence over the global quota. Both quotas require the list. Older hosts ignore the scoped quota. The list grants no manual runs, custom jobs or schedules.

The normal automatic allowlist takes precedence. Outside that list, the host requires a trusted branch push or same-repository pull request, the signed event's installation ID matching the App's stored installation, and permission under `GITHUB_ALLOWED_REPOSITORIES`. Manual-only repositories remain manual. Only the active `ci` workflow can start. Its source at the triggering commit must match the default branch. The host checks the decoded graph against the generated command forms before starting jobs. No named machines, custom timeouts, repository secrets, manual runs or schedules are granted.

Jobs use registry-only egress, a fresh checkout and the image's default toolchain. Each machine installs dependencies independently for a package project. A cold run can repeat downloads, install scripts and prerequisite builds across shards. Allow for those costs when comparing elapsed time and aggregate compute. Yarn is resolved by release through npm. The sandbox includes bubblewrap for Linux targets that require it. A host that cannot enforce a target's sandbox refuses that target. Jobs receive no shared cache credentials.

## Schedules

```
GitHub ──push to the default branch──▶ POST /api/github/webhook (REPO_FLOWS on): triggers/Dispatch, and triggers/Sync (triggers/sync:<delivery>)
triggers/Sync { delivery, repo, defaultBranch }
  triggers/Register ── .smithers/factory.json at the default branch (App): its cron rows whose flow.ts is there
                    └─ TriggerStore.register each; a stored trigger of the repository the manifest dropped, enabled: false

any FlowExecution alarm ──▶ triggers/Tick { from, until }, once a minute window (triggers/tick:<from>)
ChatApi cron (*/5 * * * *) ──▶ triggers/Tick { from, until }, belt-and-suspenders self-healing wake-up
  triggers/Since ── TriggerStore.lastHeartbeat: the last tick's instant, or none
  triggers/Fire  ── Scheduler.tick({ since, host: "cloudflare", startTimeout: 30 s }): each due occurrence ─▶ repo/Run
  system/sleep   ── until the window's end; the alarm that ends it starts the next window's tick
```

A `cron` row starts its flow on a schedule, through `@smthrs/triggers` ([library catalog](../../../../docs/libraries.md): "Start flows on a cron"). Its fields are the package's `Schedule`, with the package's defaults:

```json
{ "on": "cron", "flow": "nightly", "cron": "0 3 * * *", "timezone": "Europe/Paris", "overlap": "skip", "catchUp": "none", "maxCatchUp": 0 }
```

| Field | Meaning |
|---|---|
| `cron` | five fields: minute, hour, day of month, month, day of week. A seconds field is refused: one tick a minute can't tell seconds apart |
| `timezone` | an IANA name; UTC when absent |
| `overlap` | `skip` (default): a minute whose last run is still working is skipped; `buffer-one`: one waits for it; `supersede`: the run is stopped and the new one starts |
| `catchUp`, `maxCatchUp` | what a tick owes for minutes it missed: `none` (default) only the latest, `one`, or `all` up to `maxCatchUp` |

- **What it starts.** `repo/Run` at the default branch's head as the App reads it then, `ref: refs/heads/<default branch>`, `event: "schedule"`, with secrets, and `{ schedule: "<cron>" }` as its input beside the run's fields, so a flow with two schedules can tell them apart. Its row's event is `schedule`, and the Runs list says so.
- **One run per occurrence.** A run's execution id is `<flow>:cron-<16 hex of the trigger id's SHA-256>-<YYYYMMDDTHHMM>Z`. A tick that starts an occurrence again starts the same run at the commit its row recorded.
- **The default branch decides.** Only a push to the default branch syncs, so a branch can't schedule itself. A trigger's id is `<owner/name>#<flow>#<cron>#<timezone>`; the store has no delete, so a row the manifest dropped (or the whole manifest) stays, disabled. A flow is scheduled once its `flow.ts` is on the default branch. A row the package refuses (`0 0 30 2 *` never happens) is skipped with `ci.schedule.refused` and its code; the rest stand.
- **One tick a minute, no loop.** Every `FlowExecution` alarm starts the minute's `triggers/Tick` once (`Flows.startEachWindow`), as it starts the database sample. A tick sleeps to its window's end on a durable timer, and the alarm that ends the sleep starts the next window's. Nothing runs between ticks: `Scheduler.tick` takes the last tick's instant (the store's heartbeat) and answers once its launches are recorded, and the next tick settles the runs from their rows (`done`, `failed`, `stopped`).
- **Self-healing Cloudflare Cron Trigger.** `ChatApi` declares a belt-and-suspenders Cloudflare Cron Trigger (`*/5 * * * *` in `worker/ChatApi.ts` and `worker/ChatApiProgram.ts`). Every five minutes Cloudflare invokes `Cron.scheduledWake`, which calls `Cron.ticker` through `FlowStarter` when `REPO_FLOWS=true` and the GitHub App is configured. Even after a cold deploy or an idle gap with no pending `FlowExecution` alarm, `triggers/Tick` wakes up automatically, stays idempotent per minute window via `Flows.startEachWindow`, and records a bounded `ci.schedule.cron_wake` log and span with no secrets. When `REPO_FLOWS` is off or the App is unconfigured, the scheduled handler is a clean no-op.
- **Retries.** A tick that left a trigger undispatched, or a store that didn't answer, fails `triggers/Fire` and tries again with the same `since`, up to five times within the minute; the claim protocol keeps each occurrence to one run. A start GitHub or the host couldn't make (`runner_unavailable`) stays pending for the next tick. A repository outside `REPO_FLOWS_REPOSITORIES`, or a branch the App can't read, fails that occurrence.
- **Schedule-only admission** (decision 0189). `REPO_FLOWS_SCHEDULES` is a JSON array of exact trigger ids (`repo#flow#cron#timezone`) that may register and fire even when their repository is not in `REPO_FLOWS_REPOSITORIES`. The repository must also be in `REPO_FLOWS_MANUAL_REPOSITORIES`. Runs carry no secrets. Only the listed triggers register; push, PR, manual dispatch and retries are unaffected. Removing an id from the allowlist (or the repo from `REPO_FLOWS_MANUAL_REPOSITORIES`) prevents firing; the next registration with other scoped triggers for the same repo disables the removed trigger. Default empty.
- **The store.** `SqlTriggerStore` on the deployment's Postgres, in the schema `smithers_triggers`: its own tables and migrations, apart from the app's and the engine's `smithers_flows`. Every write goes through the durable writer.
- **Off unless `REPO_FLOWS=true`** and the GitHub App is configured: without both, neither `FlowExecution` alarms nor the Cloudflare Cron Trigger start a tick.

### When a schedule did not fire

1. **Registered?** The default-branch push's `ci.schedule.register` line: `outcome` `registered` with counts, `not_allowed`, or `unreadable`; `ci.schedule.refused` names a row the package refused. A schedule changes only with a push to the default branch.
2. **Ticking?** One `ci.schedule.tick` line a minute with `outcome: clean`, backed every five minutes by `ci.schedule.cron_wake` (`outcome: triggered`). `smithers_ci_schedule_ticks{outcome}` counts `unclean`, `failed` and `not_started` (an alarm or scheduled wake could not start the tick). No line at all means `REPO_FLOWS` is off, the GitHub App is unconfigured, or the Cloudflare Cron Trigger is missing on `ChatApi`.
3. **Started?** `ci.schedule.start` with the run's `executionId`, or why not: `not_allowed`, `refused` (no input, no default branch, the App can't read it) or `unavailable`. The package's `flows_trigger_fires` ledger in `smithers_triggers` holds each occurrence's outcome: `launched`, `completed`, `skipped` (overlap), `failed`.

## Observability

| Name | Kind | Fields |
|---|---|---|
| `ci.job.call` | log | `run`, `repo`, `job`, `call` (`checkout`, `step`, `release`), `outcome` |
| `smithers_ci_job_calls{call,outcome}` | counter | `checkout`: `exact`, `refused`; `step`: `passed`, `failed`; `release`: `slept`, `busy`, `gone` |
| `ci.machine.request` | span | `ci.machine.id`, `ci.machine.call`, `ci.machine.operation`, `ci.machine.ms`, `ci.machine.outcome` |
| `smithers_ci_machine_ms{operation,outcome}` | histogram | Machine request time for `checkout`, `step`, `release` by transport outcome `answered` or `unavailable`. A failing check can have a successful transport. |
| `ci.repo_flow.plan` | log, span | `run`, `repo`, `flow`, `sha`, `outcome` (`planned` or the refusal), `jobs` |
| `ci.repo_flow.status` | log | `run`, `repo`, `flow`, `sha`, `state`, `outcome` (`sent`, `refused`, `dropped`), `errorCode` |
| `ci.realm.plan`, `ci.repo_flow.report` | span | `smithers.ci.flow` |
| `ci.dispatch` | log | `delivery`, `repo`, `event`, `sha`, `outcome` (`matched`, `none`, `no_manifest`, `unreadable`), `flows` |
| `ci.start` | log | `delivery`, `repo`, `flow`, `executionId`, `outcome` (`started`, `not_started`, `existing`, `limited`, `not_allowed`), `errorCode` |
| `ci.dispatch.match`, `ci.dispatch.start` | span | `smithers.ci.delivery` |
| `ci.schedule.register` | log, span | `delivery`, `repo`, `outcome` (`registered`, `not_allowed`, `unreadable`), `registered`, `unchanged`, `disabled`, `refused` |
| `ci.schedule.refused` | log | `delivery`, `repo`, `flow`, `errorCode` (the package's code) |
| `ci.schedule.since`, `ci.schedule.fire` | log, span | `from` (`smithers.ci.window`), `since` |
| `ci.schedule.tick` | log | `from`, `outcome` (`clean`, `unclean`, `failed`, `not_started`), `at`, `errorCode` |
| `ci.schedule.cron_wake` | log, span | `cron` (`smithers.ci.cron`), `scheduledTime` (`smithers.ci.scheduled_time`), `outcome` (`triggered`) |
| `ci.schedule.start` | log, span | `repo`, `flow`, `executionId`, `outcome` (`started`, `not_allowed`, `refused`, `unavailable`), `errorCode` |
| `ci.schedule.inspect`, `ci.schedule.cancel` | span | |
| `smithers_ci_schedule_registrations{outcome}`, `smithers_ci_schedule_ticks{outcome}`, `smithers_ci_schedule_starts{outcome}` | counter | |
| `Scheduler.runOnce`, `Scheduler.launch`, `smithers.triggers.*` | span, metric | the package's own ([api](../../../../packages/smithers/agent/triggers/docs/api.md#scheduleroptions-and-service)) |
| `sandbox.artifact` | log, span | `method` (`GET`, `PUT`, `other`), `outcome` (`stored`, `read`, `absent`, `bad_name`, `no_scope`, `method`, `length_required`, `too_large`, `store_failed`), `bytes` |
| `smithers_sandbox_artifacts{method,outcome}` | counter | |
| `sandbox.machine` | log | `branchId`, `machine`, `outcome: undeclared` |
| `smithers_ci_dispatches{event,outcome}`, `smithers_ci_starts{outcome}` | counter | |
| `github.webhook` | log | gains `dispatched`: the repository a push or pull request dispatched for; `synced`: the repository a default-branch push synced schedules for |
| `smithers_repo_flow_plans{outcome}`, `smithers_repo_flow_statuses{state,outcome}` | counter | |

A checkout refusal carries `checkoutFailure` on the durable checkout step, its numeric `exitCode` when known, a bounded machine-side `checkoutTransportCause` (`http_status`, `dns`, `missing_object`, `pack_storage`, `interrupted`, or `unknown`) plus `checkoutHttpStatus` (`100` to `599`) for `http_status`, and a bounded host-side `checkoutForge` receipt (`routing`: `reached`, `unreached`, `host_mismatch`, `no_branch`, `unscoped`, or `failed`; optional `upstream`: `github` or `deployment`; and optional per-stage `infoRefs`, `uploadPack`, and `refused` records carrying `{ source, status, outcome }`). Recording `unknown` and `checkoutForge.routing` distinguishes an unclassified or pre-machine live failure from omitted fields on historical receipts. `ci.job.call` records the same bounded fields (including `forgeRouting`, `forgeUpstream`, and per-stage `forgeInfoRefs*` / `forgeUploadPack*` / `forgeRefused*`) and the `ci.job.checkout` span carries `ci.checkout.failure`, `ci.checkout.stage`, `ci.checkout.exit_code`, `ci.checkout.transport_cause`, `ci.checkout.http_status`, and `ci.checkout.forge.*`. Raw stderr, command output, URLs, customer content, secrets, and upstream response bodies stay out of these records. Earlier receipts can omit the failure category, transport cause, or forge receipt and carry a null exit code. A failed checkout skips every declared job step.

The job retains the compatible `clone` category. The `checkoutStage` field on `ci.job.call`, the `ci.checkout.stage` span attribute and the job view decode the host’s numeric exit. For a pinned job, checkout reports initialization (73), remote configuration (74), revision fetch (75), or working copy checkout (76). An earlier pinned receipt with code 72 leaves initialization, remote configuration and fetch indistinguishable.

No record carries a flow's source, a command, its output, an artifact's name or content, or a secret.

## Tests

| Test | Proves |
|---|---|
| `packages/smithers/flows/sandbox/test/CiJob.test.ts` | the flow on the memory engine: order, skip after a failure, a timeout, another commit, the schemas' refusals, and two jobs as two child runs where one fails and its sibling passes; `ci/graph`'s waves and their order, a failed need skipping its dependents and theirs, a graph refused before anything runs, and each job's machine name reaching the host |
| `worker/flows/CiJobMachine.test.ts` | the app's machine on the Node host: one machine per run and job, a job's named machine on its `SandboxBranch`, the `ci` user, one call id per call, a lost step, a machine that couldn't start |
| `worker/flows/CiJob.docker.test.ts` | real containers of the branch sandbox's image, commands as a user of their own: two jobs at once, each at exactly a commit of `roninjin10/smithers-github-tests` fetched from GitHub, Node v26.5.0 and pnpm 11.25.0, `exit 1` failing while its sibling passes, and a background process a step left stopped by the release |
| `worker/branch/Machines.test.ts` (`routed`) | each call reaches the object of the branch's machine; its keep names the machine; an undeclared machine wakes nothing and every call fails `undeclared` |
| `worker/branch/JobMachines.test.ts` | the gate declared exactly when `GATE_IMAGE` names an image; `GATE_INSTANCE` and its default |
| `worker/flows/SandboxKeep.test.ts` | a job machine's keep asks that machine, by the name its payload carries |
| `worker/branch/Artifacts.test.ts` | the artifacts handler over Miniflare's R2 in Node: a 3 MiB round trip, another run's scope reading nothing, an empty artifact, 400, 403, 405, 411 and 413, a failing bucket's 502, and the log and counter |
| `worker/branch/Artifacts.workerd.test.ts` | the handler bundled as Alchemy bundles ChatApi, in workerd over a real R2 binding and `FixedLengthStream`, through real HTTP: a 16 MiB round trip, 403, 400, 405, and 411 for a streamed body |
| `worker/branch/Checkout.test.ts` | the checkout of one commit by its id, detached and shallow, and a commit the forge lacks |
| `worker/ci/Realm.test.ts` | the realm in Node's QuickJS: a TypeScript flow's jobs; a body deciding from its payload; refused imports, used or not, static or aliased; a loop, a memory bomb and a runaway recursion stopped; syntax, throws, a forged `JSON.stringify`, bad or repeated jobs, a wrong tag; machines and needs planned, and a need on a later, undeclared or own job refused; a flow's inputs read as JSON Schema without running its body, and the fields, payloads and counts a form can't take refused; inputs reaching the body |
| `worker/ci/Realm.workerd.test.ts` | the realm in local workerd, bundled as Alchemy bundles ChatApi: a flow planned, and a loop stopped by the step budget, since workerd holds its clock still while code runs |
| `worker/ci/RepoFlow.test.ts` | `repo/Run` on the Node host against the scripted GitHub: flow.ts read at the commit, two jobs on two machines, `smithers/ci` pending then success or `Failed: lint`, a job after its need and skipped when it failed (`Failed: build, test`), no flow or a refused one running nothing, missing permissions, and GitHub's and Postgres' outages retried; a run by hand's inputs reaching the body; Retry failed's `only`; a run whose jobs failed settling its row `failed`, a passed one `done` |
| `worker/ci/Hosted.test.ts` | generated files through QuickJS and the job engine with two real offline npm processes, isolated directories and a simulated machine transport |
| `worker/ci/HostedPolicy.test.ts` | default-off gating, installation and source binding, Postgres concurrency, quotas, job restrictions and durable dispatch |
| `worker/ci/Triggers.test.ts` | the manifest's rows (a Plugin.Manifest only; rows this slice can't read skipped) and matching: branches, tags, tag-only triggers, pull request actions and base branches, globs; `manual` rows, which no event matches; `cron` rows on the package's `Schedule` with its defaults, five fields only |
| `worker/ci/Dispatch.test.ts` | a delivery as the webhook names it (push, tag, deleted, pull requests from the repository, a fork or below Member); `triggers/Dispatch` on the Node host: active flows started under `<flow>:<delivery>`, a fork without secrets, a trigger only the branch adds starting nothing, no manifest, unreadable, outages retried |
| `worker/ci/Cron.test.ts` | `triggers/Sync` on the Node host: active flows' cron rows registered, a refused row skipped, dropped rows disabled, unchanged rows left alone, another branch's rows ignored, not allowed, unreadable, outages retried; the tick's steps on the test clock: a first tick firing nothing, the passed minute started once as a `schedule` run at the default branch's head, overlap `skip` across ticks, allowlist and unreadable branch failures, GitHub or the host unavailable left pending and started next tick, a replay at the recorded commit, run states from the row, cancel, an unclean tick and a store outage retried; one tick a minute from the alarms and `scheduledWake`; `triggers/Tick` on the Node host; end to end on the execution host's handlers: an alarm starts the minute's tick, whose alarm starts `repo/Run` with event `schedule`; `REPO_FLOWS_SCHEDULES` (decision 0189): scoped register requires `REPO_FLOWS_MANUAL_REPOSITORIES` and admits only the exact trigger id, fire carries no secrets and binds the trigger id, fully admitted repos unchanged, revocation and manual removal prevent firing, stale rows stay enabled but runner refuses, trigger id mismatch does not start, no widening when empty |
| `worker/ChatApi.cron.test.ts` | `ChatApi` declares `crons: ["*/5 * * * *"]`, Alchemy's `CronEventSource` dispatches `scheduled` events to `Cron.scheduledWake` / `Cron.ticker` idempotently per minute window with bounded non-secret telemetry when `REPO_FLOWS=true` and the GitHub App is configured, and is a clean no-op when `REPO_FLOWS=false` or the App is unconfigured |
| `worker/github/Api.test.ts` | with `REPO_FLOWS` on, a push of any installed repository starts its `triggers/Dispatch`, and a push to the default branch its `triggers/Sync`; off, nothing |
| `e2e/ci.spec.ts` | a deployment's App installation pushes a real commit; its real GitHub delivery is found by SHA in ChatApi's tail. Local development pushes as a person and signs its own delivery. Both watch the repository run, each job on its own machine, and `smithers/ci` success on the commit as GitHub shows it |

The deployment spec needs `E2E_REPO_FLOWS_REPOSITORY` (the scratch repository holding the fixture), `GITHUB_APP_ID` and `GITHUB_APP_PRIVATE_KEY` through the vault's environment wrapper, and `CLOUDFLARE_API_TOKEN` plus `CLOUDFLARE_ACCOUNT_ID` for ChatApi's tail (`E2E_CHATAPI_SCRIPT` may select its script). The target must enable and allow that repository's flows; the App must be installed with Contents and Commit statuses write. The spec declares `repoFlows`, `githubAppKey` and `localLogs` in `e2e/target.ts` and skips with a reason when credentials are absent. Its short-lived installation token is restricted to that repository, Contents write and Commit statuses read. The SDK keeps credentials redacted, including errors and their causes; authenticated GitHub requests stay outside Playwright so no request attachment contains the token, JWT or key. Local runs instead declare `githubPushToken` and `webhookSecret`, supplied by `E2E_GITHUB_TOKEN` and `E2E_GITHUB_WEBHOOK_SECRET`. The deployer runs production e2e and generates the CI and run-view recordings.

### Hosted deployment smoke test

The deployment spec also accepts `E2E_HOSTED_CI=1`. Use a separate, public scratch repository named `smithers-hosted-ci-e2e` outside `smithersai`, with the App installed and the operator quota enabled. Keep it off the automatic and manual allowlists. The spec requires a committed `.smithers/hosted-ci-e2e.txt` containing `smithers-hosted-ci-e2e` before it writes a temporary branch.

Give this scratch repository an npm package with no dependencies and two scripts, `test` running `test -f ci-e2e.txt` and `lint` running `bwrap --ro-bind / / --unshare-net -- /bin/true`. Generate and merge its files with `smithers-ci setup --hosted`. Use an existing deployment test session and the credentials described above with the scratch repository as `E2E_REPO_FLOWS_REPOSITORY`. From `apps/mvp`, run `E2E_HOSTED_CI=1 pnpm exec playwright test e2e/ci.spec.ts --project=deployment --no-deps` with `BASE_URL` set to the deployment. The spec requires the hosted execution ID, both checkouts, four steps and the successful commit status on GitHub. It fails if nested Linux isolation is unavailable.

### Repository rollout allowlist

`REPO_FLOWS=true` enables dispatch admission. `REPO_FLOWS_REPOSITORIES` is a comma-separated list of `owner/name` values (for example `smithersai/smithers,acme/widgets`), trimmed and case-insensitive. Unset or blank allows none; invalid entries authorize nothing. Matching records `not_allowed` in the durable step result, `ci.dispatch` log and dispatch counter before reading GitHub. ChatApi captures this set alongside `REPO_FLOWS` while Alchemy builds the program and injects it into both dispatch steps; neither step reads ambient runtime Config. Starting checks the captured allowlist again and records a denial with a `ci.start` log. A changed allowlist takes effect with the next deployment. GitHub installation access alone never authorizes repository flows. `REPO_FLOWS_MANUAL_REPOSITORIES` adds repositories to the manual routes only. Only the automatic list admits custom push, pull request or cron flows. The separate [generated hosted CI](#generated-hosted-ci) policy permits bounded `ci` jobs.

The legacy `summary`/`flows`/`on`/`github` factory format in smithersai/smithers at `eeb01ea499d0` produces no triggers. Only supported plugin manifest trigger rows are eligible; the committed exact fixture proves legacy data never runs silently.

Custom allowlisted triggers record the repository association in an app-database transaction around the start request. A conflicting intent or unavailable execution object rolls the association back before the durable action retries.

Hosted admission requires database migration `0143_hosted_ci_pending`. The quota reservation and original launch details commit together before the first start request. The private table keeps the execution ID, original repository spelling, installation ID, reviewed digest and delivery state separate from the public run projection. Delivery claims the intent for one minute with a committed update. No database lock spans the hosted start RPC. The durable `triggers/StartHosted` action retries an unavailable receiver without a wall-clock deadline, doubling from one second to five minutes. It rechecks policy and installation on each attempt. The original owner can reclaim immediately, so recovery needs no new GitHub delivery. Failed requests release the claim, and another delivery can recover it after a crash when the lease expires. Matching and ordinary allowlisted starts retain their 30-minute retry window. If a request or reply is lost, the durable dispatch retries with the original event, ref and digest, even when the quota is full. The execution object deduplicates the same ID and intent. A concurrent delivery for that commit can finish the same pending launch. After acknowledgement the entry counts toward installation capacity without authorizing another delivery. Settled entries older than an hour are removed on the installation’s next admission.

If installation access or deployment permission is withdrawn while delivery is pending, the durable owner requests cancellation from that execution's object. The object records a permanent cancellation marker before confirming. Only then can an absent engine row settle as stopped. An active engine run keeps its slot until it settles. An unavailable receiver leaves the reservation charged and the cancellation retryable. Stopped launches still count toward the hourly limit.

## Report a Smithers CI issue

On a [CI guide](https://ci.smithers.sh/docs), open **Report an issue**.
The form sends the summary and public page path to the bug worker with
\`source\` set to \`smithers-ci-docs\` and \`reporter\` set to \`human\`.
Use the private security link for vulnerabilities. Email support for a reply.

From a trusted Smithers checkout, run
\`pnpm exec smthrs flow start report-ci-bug --data '{"problem":"mismatch"}'\`.
Choose \`mismatch\`, \`missing\`, \`crash\` or \`partial\`. A person reviews the exact
draft and destination before the agent can submit. Only \`accepted\` has a
receipt. A decline sends nothing. If the result is \`unconfirmed\`, check with
support before retrying. The worker may have saved the report.

Run \`node --test packages/ci/scripts/report.browser.mjs\` and, in
\`.smithers/flows\`, \`node --import vibelang/register --test test/report-ci-bug.test.ts\`.
These tests use local intake or transport doubles and allow two seconds for
the receipt after the simulated service responds or the person approves.
