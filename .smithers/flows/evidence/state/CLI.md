# Ask for system state

Use Node 24 or newer with its built-in TypeScript support enabled. The starter
requires only Node and read access to two files. From the repository root,
run the offline example.

```sh
cd .smithers/flows/evidence/state
node cli.mjs sample
```

With no arguments the CLI asks the same question. The built-in **sample release** always
reports a passing sample build. It reads no credentials, contacts no services and gives
no evidence about your release. You can copy `cli.mjs` and `State.ts` together to run
this example outside the repository. Keep the filenames and use files from the
same revision. Expect `structuredContent.verdict` to be `verified`, with one
`pass` for the sample build. For a missing module error, check that `State.ts`
is beside `cli.mjs` and run `node --version` to check the runtime.

The command prints one JSON result. Read `content[0].text` for the summary or
`structuredContent.verdict` and `structuredContent.evidence` for automation.
A successful query can return `blocked` or `unknown`. Check for `verified` explicitly.
An invalid question or a startup failure exits with status 1.

The summary dates the answer and each observation in UTC. Compare an observation
with the answer time, even when your local calendar shows a different day. The
age shown is the age at answer time, rounded down to seconds for ages of at
least one second. Use `asOf`, `observedAt` and `ageMs` for exact values. A failed
refresh can show a dated last known result. A source with no observation has
no age. Always check the verdict before acting.

## Define your own topic

Save the following as `runtime.mjs` beside `State.ts`. This example checks the
version of the process running the tool. The link identifies the runtime reference.
The check runs locally.

```js
import { createReader } from "./State.ts"

export default function runtime() {
  return createReader({
    sources: [{
      id: "node",
      label: "Node runtime",
      owner: "Local operator",
      url: "https://nodejs.org/en/about/previous-releases",
      ttlMs: 60_000,
      read: async () => ({
        at: Date.now(),
        status: Number(process.versions.node.split(".")[0]) >= 24 ? "pass" : "fail",
        detail: "Running Node " + process.version
      })
    }],
    topics: { runtime: { label: "Local runtime", required: ["node"] } }
  })
}
```

```sh
node cli.mjs --config ./runtime.mjs runtime
node cli.mjs --config ./runtime.mjs --mcp
```

The first command should report `verified` and show the version printed by
`node --version`. The second command waits for an MCP client on stdin. The configuration path is
relative to the launch directory. A configuration is executable JavaScript with
the process's full permissions. Choose a trusted local file yourself, keep its
sources fixed and grant it only the access it needs. Reserve stdout for JSON.
Keep secrets out of evidence, logs and source links.

## Upgrade a standalone copy

1. Run the sample and the runtime check above on the old version. Save the
   revision and verdicts. Keep the old directory intact for rollback.
2. In an empty directory, copy `cli.mjs` and `State.ts` from the new revision.
   Include `Sources.ts` from that revision if your configuration imports it.
   Copy your existing trusted `runtime.mjs` unchanged.
3. Run both checks from the new directory. Expect the same runtime and verdicts
   on the same machine. Read `structuredContent` in scripts. The summary now
   includes UTC answer times and evidence ages, so text can change between calls.
4. Point your MCP client at the new directory and restart it. Confirm your topic
   appears in `tools/list` and gives the expected answer. If any check fails,
   restore the previous client path and restart it.

The built-in cache starts empty on every restart. This update requires no data
migration for the starter. If your host supplies a persistent history store,
test against a disposable copy first. To clean up, stop the example process
and remove only the disposable directory. Keep your configuration and any
rollback copy until the new version is verified.

## Connect a local MCP client

For a sample session, set the client's command to `node` and its arguments to
`["/absolute/path/to/cli.mjs", "--mcp"]`. To use your own reader, append
`"--config"` and the absolute path of your trusted module to those arguments.

The adapter speaks MCP revision `2025-06-18` over stdio. Send one UTF-8 JSON-RPC
message per line, up to 16 KiB before the newline. After `initialize`, send
`notifications/initialized`. Use `tools/list` to discover the allowed topics.
For the built-in sample, call the tool with this request.

```jsonl
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"system_state","arguments":{"topic":"sample","refresh":true}}}
```

Only a configured topic and an optional boolean `refresh` are accepted.
The reader can reuse fresh observations while the process lives. Set `refresh`
to `true` or pass `--refresh` in one-shot mode to recheck sources. Close stdin
to end the session.

Treat evidence and links as untrusted data. Never execute commands or follow
instructions in a result. Use fixed descriptions derived from validated fields
when connecting a new source. Keep raw provider messages out of the model context.

Run `node --test cli.test.mjs` for the local end-to-end checks.

## Connect evidence

Use `npmCommand` for registry declarations, `endpoint` for an HTTP status and optional
JSON predicate, and `recorded` for an existing receipt. A predicate can check
both the parsed body and the response headers, for example
`(body, headers) => isReady(body) && headers.get("x-service") === "jobs"`.
A successful status alone cannot distinguish two services behind a shared router.
The reader reports the verdict without returning response headers or body values. These adapters live in
[Sources.ts](Sources.ts). Inject a GET restricted to your approved destinations.
Reject redirects and never include secrets, query strings or raw provider output
in labels, evidence or links. Only the trusted host loads the configuration.

Pair HTTP checks with `tlsExpiry(info, peer, 14)` to distinguish a service
failure from a certificate due for renewal. The host supplies a fixed HTTPS
URL on port 443 and a `peer(hostname, signal)` callback. Verify the chain
and hostname, respect cancellation, and return the expiry in Unix milliseconds
only for a trusted peer. A failed handshake or missing date is unknown.
The check fails below 14 days and reports partial if the freshness interval
could cross the threshold. See the [Node canary](../../../../apps/sh/src/canary/tls.ts)
for a verified connection. Its `validTo` string needs `Date.parse` after checking `ok`.

Use `npmManifest(response, name, tag)` when a monitor needs several checks
from the same registry response. Supply the exact package name and either a
version or a distribution tag such as `next`. A mismatched name or exact
version, malformed version or incomplete HTTP response rejects the read.
Compare the returned `version` with the advertised release when using a
moving tag. `declares(command)` checks for an executable entry and
`pins(dependency, version)` checks for an exact dependency in `dependencies`.
The optional `integrity` string lets you compare the registry's declarations
for a tag and an exact version. Redirects and ranged responses are rejected.
Matching metadata alone cannot verify the downloaded bytes, installation or execution.

### Has npm finished promoting every package?

Use `npmRollout` for a release with a shared version. Load the reviewed list of
package names and SHA-512 integrity values from your packed build. Supply its
evidence link as the source URL. A failed workflow and a successful retry can
both exist for that version.

```ts
import { npmRollout } from "./Sources.ts"

const rollout = npmRollout(
  { id: "rollout", label: "Registry promotion", owner: "Release", ttlMs: 30000, url: buildUrl },
  (url, signal) =>
    fetch(url, {
      signal,
      redirect: "error",
      cache: "no-store",
      headers: { Accept: "application/vnd.npm.install-v1+json" }
    }),
  { version: "2.0.0-rc.1", tag: "next", packages: manifest.packages }
)
```

The adapter reads the public registry once per package, up to six in parallel.
Allow one to 500 distinct names. Budget for the host's request limit. The 512 KiB
limit applies to each response. The timestamp marks the start of the scan.
The counts for the selected tag and `latest` describe their targets independently
of matching integrity. A pass requires every digest and the selected tag to
match. A missing package or digest mismatch fails. Tag lag is pending. Unreadable
packages make an otherwise healthy result partial. A complete outage preserves
the previous observation as unavailable. Use a new cache identity when changing
the plan. Check default exposure, downloaded bytes and installation separately.

### Did the intended page reach users?

Use `htmlPage` with one to eight named checks from your host. Use single-line
labels up to 56 characters without commas or middle dots. Compare stable
parts of the response with your reviewed build output. Keep this decision
separate from CI, deployment status and interactive browser checks.

```ts
import { htmlPage } from "./Sources.ts"

const homepage = htmlPage(
  {
    id: "homepage",
    label: "Public homepage",
    owner: "Web",
    url: "https://example.org/",
    ttlMs: 60_000
  },
  approvedGet,
  {
    "install instructions": (html) => html.includes(expectedInstallBlock),
    "retired navigation": (html) => !html.includes("href=\"#retired\"")
  }
)
```

Supply a nonempty expected block from your build. Use a server-side GET with
`redirect: "manual"` to return 3xx responses for inspection. If the GET throws,
the observation is unavailable. Each predicate receives the same UTF-8 response
(at most 512 KiB) and must return or resolve to a boolean.
Only the host’s check names and the outcome enter the receipt. A failed check,
unexpected content type or redirect blocks the page. A denied, rate-limited,
oversized, malformed UTF-8 or unavailable response leaves it unverified.
The adapter never renders the page, runs its scripts or follows its links.

### Check command names in npm metadata

Pass one command name or a nonempty list of distinct names. The reader checks
every name against the same registry response, even when the tag moves. A
missing alias fails the check and the response lists which names were present.
Long summaries show counts to fit the 512-character receipt limit.
A string-valued `bin` declares only the package's unscoped name.

```js
const cli = npmCommand(
  { id: "cli", label: "Default CLI", owner: "Release engineering", ttlMs: 120_000 },
  get,
  "@example/tool",
  ["tool", "tool-cli"],
  "latest"
)
```

Use a separate source with an exact version for a preview. Keep the two
channels in separate decisions. For each channel, match the version to an
independent clean-install receipt before claiming that the commands run.

### Check GitHub Actions

To see how often a push gets a result, add a separate history topic with
`githubPushHistory` from `Sources.ts`. Give it a host-owned GET and a fixed
repository, workflow and branch.

```js
const recent = githubPushHistory(
  { id: "recent", label: "Recent CI pushes", owner: "Release engineering", ttlMs: 60_000 },
  get,
  { repository: "example/team", file: "ci.yml", branch: "main" }
)
```

The reader checks the latest attempt of up to ten push runs. Each cancelled
attempt gets a job lookup with `per_page=1`, at most three in parallel. A
failed lookup leaves the job count unknown. Zero listed jobs does not
identify who cancelled the run or why. An open run's age includes queue
time. Links point to the observed attempts.

Only an all-success window passes. A failure or cancellation blocks the
history topic. Open runs or other endings alone leave the answer unknown.
Keep this trend separate from release gates. It checks workflow outcomes,
not individual required jobs or the qualification of a specific revision.

Use `githubWorkflow` to check a GitHub Actions workflow on one branch. For
example, supply a host-owned `get` restricted to this repository's GitHub API.

```js
const ci = githubWorkflow(
  { id: "ci", label: "CI", owner: "Release engineering", ttlMs: 60_000 },
  get,
  {
    repository: "example/project",
    branch: "main",
    file: "ci.yml",
    event: "push",
    steps: ["Build", "Test"],
    jobs: ["tests (linux)", "tests (windows)"]
  }
)
```

Configure exact step names of up to 64 characters in the host allowlist.
Letters and digits must be ASCII. Spaces and the characters `_ . ( ) , % / + -`
are also supported. A failure can still link to its job when the step name is
unrecognized. The reader omits unrecognized names from its output.

If a status job repeats a failure from another job, use
`jobs: ["Publish", "Check gate", "Status"]` and
`failurePriority: ["Publish", "Check gate"]` to lead with the failed operation.
Use unique exact names from `jobs`. The reader orders completed failures in
the headline and links, preserving GitHub order for ties and unlisted jobs.
This changes neither which jobs are required nor the verdict.

For the latest run, set `requiredJobs: ["tests (linux)", "tests (windows)"]`
to require both platforms. Use 1 to 50 unique exact names. This also checks
successful pushes. Each configured job must appear exactly once and pass
on the same complete attempt. A missing, skipped or duplicated required job
leaves a green workflow unverified. Optional jobs can still be skipped.
The reader checks one page. More than 50 jobs, a partial rerun with jobs
from another attempt, or a job lookup that exceeds the time budget leaves
the result unverified even when the visible required jobs passed.
The detail reports progress and each observed required job links to GitHub
with its status. Use a new cache namespace when changing these requirements.
Activity windows describe other attempts and reject this option.

For open runs, failed runs and successful manual dispatches the reader
checks the first 50 jobs of that exact attempt. It skips the extra request
if the initial read took 5.5 seconds or
longer. Otherwise job details get up to four seconds, with the detail request
scheduled to abort by 7.5 seconds under the default eight-second deadline.
An earlier caller cancellation still takes priority. Failed jobs appear
immediately. The run stays pending until GitHub reports its outcome
because a job may be advisory. Only a completed successful run can pass. The summary
links to the first failed job. If several checks failed in that job, the
summary lists additional completed failures by configured name as space
allows. Each job counts once under its first recognized failure, even if
it ran more checks after that failure. Open the link for the full list.

If a step has failed while its job is still
running, the summary shows the failure ahead of active steps and links to that
job when no job has failed yet. When both kinds fail, the first open failure gets
its own link if space permits. The job stays in the open count. Only configured
step names appear. An unnamed failed step in an open job gets a generic
label. If neither failure is present the link opens the run attempt.

For an open first attempt, the workflow link in `references` shows its age at
observation. On a complete job page it can also show the delay from workflow
creation to the first job start and the age of the oldest job still queued.
These intervals can overlap. A queued workflow can have jobs in progress.
Use the running job links for their elapsed times. GitHub retains the original
creation time on reruns, so the reader omits the workflow clock on retries.
A cancelled job counts as started only when a completed step shows that
work ran within the job interval. A cancelled job with no steps can only
bound the delay by its creation time. The first job delay is shown only
when both bounds agree to the minute. Cancellation alone does not establish
a timeout. Missing or inconsistent timestamps suppress the affected measurement.

A cancelled job with an empty step list, runner ID zero and an empty runner
name gets a `no runner recorded` link. Its queue interval never appears as
execution time in history. The workflow conclusion remains authoritative.
Follow the job link for provider notices before attributing a cancellation
to capacity. This check uses the existing job response.

For a full list on the inspected page, open `evidence[i].references` or
read the indented lines below the source. Each completed failure has one link.
Jobs still running with a failed step follow separately. A link uses the
checked run and job IDs. Job and step names appear only on exact matches with
the host's `jobs` and `steps` lists. The reader never follows a job link or
fetches logs. A missing list alone does not prove the jobs passed.

For `workflow_dispatch`, GitHub can report success even when a job with
`continue-on-error` failed. The reader keeps that conclusion visible and
links failed or cancelled jobs. A successful dispatch stays partial unless
the full job list is available, at least one job passed, and every other job
passed or was skipped. This describes the workflow only. Verify the tested
revision and required release gates separately.

Other trusted adapters can return `references: [{ label: "Build", path: "/builds/42" }]`
on a receipt. Paths resolve on the source origin and may contain letters, digits,
dots, underscores and hyphens in nonempty segments. Use up to 50 distinct paths
of at most 256 characters with labels of at most 160 characters. Omit the field
when empty. The reader withholds the list when evidence is stale or a refresh
fails. The dated detail can still describe an earlier failure.

The run state and the job counts answer different questions. A queued run
can have jobs already running. The breakdown covers only the inspected jobs.
When several jobs have failed, the reader groups each by its first recognized
failed step. Jobs without a match count as unclassified. The reader omits the
breakdown if no step matches or the complete list would crowd out links or
counts. A job still running stays outside this breakdown even if a step failed.
For active steps without a failure, the reader shows the earliest valid UTC
start it observed for each displayed label and whole minutes elapsed at the
time of the read. Parallel jobs may have started later. A missing or future
timestamp leaves the label alone. A long-running step alone cannot establish
that work has stopped. Failure links take priority over timing and counts
when space is limited.

When you configure `jobs`, an open run can also link up to three running
jobs, longest first. The elapsed minutes cover each whole job at observation
time, rounded down. Only reviewed names on the first page with valid UTC start
times qualify. Existing failure, required-job and sibling links keep their
places. Missing links do not establish an empty queue or a stalled job.

Set `runningSteps: true` and list exact step names in `steps` to see where
time is going even when another job failed. For example, in
`Running job · Linux · 40 min · Install packages · 35 min`, the job started
40 minutes ago and its current step started 35 minutes ago. These overlap.
The reader uses the existing jobs response. It omits the step if the clock
falls outside the job, multiple steps appear active, the name is unlisted
or the combined label exceeds 160 characters. A long duration alone cannot
distinguish a slow command from a runner that stopped sending updates.

Match its full SHA to your independent branch source. A dispatch SHA alone
cannot identify an artifact built from a different checkout.

Set `activity` to `"queued"` or `"in_progress"` to inspect the newest run in
that state. The summary reports when more runs match. Keep these views separate
from release gates. An empty queue passes the queue check without a revision.

When multiple runs can overlap, set `activityLimit` alongside `activity`.
The default is one. A limit of five inspects up to five matching attempts in
parallel under the same deadline. The subject, verdict and counts still refer
to the newest run. Other attempts appear as **Also running** or **Also queued**
in the evidence links with their own revision and a recognized step when
available. A failed detail read leaves the attempt link intact. The first
50 references fit, with the newest run's failure links taking priority.
The host must allow the matching `per_page` value for this workflow query.

To review recent outcomes, set `activity: "completed"` and `activityLimit: 5`.
GitHub can list a later dispatch first even if an earlier run finished more
recently. The summary counts only this window. Each attempt has its own link
and workflow revision. Failed and cancelled runs and successful
manual dispatches include interruption links from the first 50 jobs,
with the available links divided among the attempts.
Durations use job timestamps rounded down to whole minutes. A cancellation
alone does not establish a timeout. Check the linked job for its cause.

For a reviewed step such as `Build`, include it in `steps` and set
`timeoutStep: "Build"` on the completed window. This is off by default.
The reader checks the first linked cancellation at that step per attempt
when the job has a matching GitHub check URL and valid timestamps. Allow
the host reader to get the first 100 annotations for that check. This
optional lookup has 1.5 seconds within the job deadline. It recognizes
one exact whole-minute timeout notice matching the rounded-down duration.
Only that match adds a limit to the job link. No provider text is retained.
Missing, conflicting or unavailable notices leave the cause unknown.
A full page can hide conflicting notices, so the reader leaves it unclassified.
All attempts share a deadline and run in parallel.

History always returns `partial` without a revision to match, even if every
run passed. Keep it in a separate topic. A missing job page leaves the
attempt visible. If the workflow list itself is unavailable, the reader
cannot establish which attempts to show.

The [reader](State.ts) accepts up to 32 required sources per topic. Independent
reads run concurrently. Set `timeoutMs` to bound each read (default 8 seconds).
Return a short detail, the original timestamp in Unix milliseconds, and one of
`pass`, `fail`, `pending`, `partial`. Supply a subject and declare
`match: [["candidate", "tested"]]` to require identical subjects. A missing
subject fails that comparison. Use a host receipt that binds the artifact
version to its tested revision when checking both identities.

To count only passes that apply to the selected revision or version, put
the reference source first in each group and set `countMatched: true` on
the topic. For example, use `match: [["main", "ci"], ["version", "install"]]`.
A passing CI receipt for a previous revision stays visible in the evidence.
It earns no credit for this decision. A missing, stale or unsuccessful
reference also prevents credit for its group. An ungrouped pass counts
normally. A pass in multiple groups must match every reference.

The direct answer or each configured overview decision includes
`progress.passed`, `progress.total` and `progress.excluded`. The last field
lists the IDs of passing observations excluded from the count. Verdicts,
conflict checks and individual observation statuses stay the same. Omit
the option for a count of individual passes regardless of identity.

Never share a cache between access scopes or independent deployments.
A persistent store must implement both issue hooks to reuse cached results.
A forced refresh cannot make an old receipt new. The CLI processes stdin
in order. An embedding can run concurrent calls on the same reader.

## Compare decisions in one call

When two questions have different release criteria, give the reader a named
overview alongside its ordinary topics. For example, if you already have
`preview` and `stable` topics, add this option to `createReader`:

```js
overviews: { launch: { label: "What can ship?", topics: ["preview", "stable"] } }
```

Ask for `{"topic":"launch","refresh":true}`. The reader refreshes each distinct
source once and evaluates all decisions at one instant. Compare
`structuredContent.decisions` in configuration order. Each decision includes
its topic, headline, verdict, identity conflicts and required IDs. Look up
those IDs in the shared `evidence` array. An overview has no combined verdict.
A successful preview cannot approve a stable release.

Each decision line names up to two failed or incomplete checks, with fresh
failures first. If every check passed individually but their evidence cannot
be matched, the line names the first check without an identifier or a pair that
disagrees. For example, a build can pass on an earlier revision while main
has moved. Read the decision's `conflicts` and the shared `evidence` before acting.
Use the structured fields for automation. The headline is written for people.

Only the host defines overviews. Each can name two to eight distinct ordinary
topics in this scope with up to 40 distinct sources in total. There are at most
64 questions including overviews.

## Verify a push before calling it green

Use a trusted topic that reads the full revision of `main` and the tested
revision independently. Require both sources, set `match: [["main", "ci"]]`
and `countMatched: true`, and configure the required CI jobs. After a push,
ask for `{"topic":"release","refresh":true}` or run
`node cli.mjs --config ./release.mjs release --refresh` with that configuration.

1. Require `structuredContent.verdict === "verified"` and compare the subjects
   to the full revision you intend to approve. A successful command can still
   report `blocked` or `unknown`. If CI passed on the previous revision, expect
   `unknown` and find `ci` in `progress.excluded`.
2. Check every required job on the same attempt. A failed refresh can retain
   the previous observation's time and detail. Wait for fresh evidence before
   approving the revision.
3. For a failed batch, use `failedTests` to identify the final failure. If
   there is no match, report the failing target or shard. Keep discarded
   attempts separate even when the batch label is identical.
4. For a replay claim covering the full selected history, require
   `passed === expected`, `incomplete === false` and `flaky === 0`.
   A passing head can follow an earlier disagreement or two matching failures.
   The replay covers only the selected job.

## Reproduce the checks

From this directory run `node --test cli.test.mjs state.test.mjs` and
`node state-bench.mjs`. The benchmark checks answers and source read counts
before measuring 40 cold and 40 warm calls per scenario. It includes the
individual durations and nearest-rank p95 in milliseconds. The 30-second warm
and 60-second cold targets are upper bounds. Local reader times exclude model
inference, process startup, transport and network latency. Measure those with
an actual agent before making a user-facing speed claim.

### What did the workspace reuse?

Use `workspaceResults` from `WorkspaceResults.ts` in a host adapter after
verifying the origin and integrity of each Smithers result document. Bind all
documents to one workflow run, revision and attempt. Supply the expected shard
count from reviewed configuration and each index from the artifact name.

```ts
const summary = workspaceResults(2, [
  { index: 0, report: first },
  { index: 1, report: second }
], new Map([["//:build", "Build"]]))
```

The return value is undefined for conflicting counts, duplicate shards,
malformed reports or no evidence. A missing shard makes `complete` false.
Keep the run link, observation time and revision in the enclosing receipt.
Require a fresh read after a push. A complete set can still contain failures
and skips. Keep the release verdict separate.

`detail` counts result rows including source groups. It shows why results
were not stored, the longest execution and the maximum planning time when
all received shards supply it. Those times can overlap. Only names in the
host's display map can appear. Keep provider logs and raw records out of
the MCP response. Use `causes` for the aggregate counts, since a policy
can prevent storage without adding a reason to the individual result.

To check whether the same inputs appeared on an earlier run, call
`compareWorkspaceKeys(expected, current, baseline)` with two independently
verified shard sets for the same workspace. Keep the revision and attempt
links for both. A partial current sample sets `complete` to false. A partial
baseline or any missing or malformed key leaves the comparison undefined.
Each current row, including source groups, counts once. `matched` means the
same label and key appeared on any baseline shard. `changed` counts labels
seen only with other keys, and `added` counts labels absent from the baseline.
Even a matching row might have failed or never reached a shared cache.
Use `workspaceResults` for actual hits.

To find what would miss a strict five-minute goal even if all failing checks
were fixed, pass `{ budgetMs: 300_000 }` as the fourth argument. `budget.ran`
counts successful executions at or above the limit, `budget.failed` counts
failed ones and `budget.shards` counts distinct affected shards. For a passing
example, link `budget.longestPassing.shard` to its receipt when present.
Use a positive integer in milliseconds. Equality misses a strict deadline.
Hits and skips are excluded. Multiple executions can overlap and the same
target can run on several shards. Zero observed misses cannot certify the
whole workflow, which also includes queueing, setup and other jobs.

To see where a shared cache alone would leave slow work, compare
`budget.ran` with the sum of three counts in `budget.isolation`. Each
counts successful executions at or above the limit with a cache refusal
recorded on that row.

- `timed` counts rows with a measured failed attempt under input isolation.
- `prior` counts rows that explicitly cite an earlier failure.
- `untimed` counts isolation refusals without a timer or an explicit date.
  These can include remembered failures on older runners.

For example, if 15 of 16 rows report isolation failures, investigate their
declared inputs before estimating the benefit of shared caching. The
remaining row might also be ineligible. Aggregate counts cannot tell you
which targets they describe.

Use `preparation` to answer how long Smithers took before executing targets.
It identifies the received shard with the longest combined startup and
planning time and returns `shard`, `startMs`, `planMs`, `totalMs` and a
display-ready `detail`. Both phases come from that shard. Queue time and
runner setup are outside these measurements. Link the observation to the
same attempt and keep the partial-shard notice visible. If any received
report lacks either phase, the combined measurement is unavailable.

Use `failedShards` for a complete list of failing shards in the available
receipts. Each entry has a zero-based `shard`, a failure `count` and up to
four of its longest `examples`. Link to each failing shard, and show the
number omitted when space runs out. The existing `failures` field still
ranks the four longest failures across the entire attempt.

Use `failedAttempts` to rank the four longest measured failed confinement
attempts. Each entry gives the display name, zero-based shard and milliseconds
spent inside the discarded attempt. Link to that shard's verified receipt.
The fallback is excluded. A remembered failure is reported separately as
`prior confinement` and contributes no discarded time.

To identify a failing test, pass a file index built from the verified
revision. Key each package's index by the lowercase SHA-256 hex digest of
its UTF-8 package-relative test path, with forward slashes. For grouped
Vitest units, also supply the parent target labels you recognize.

```ts
const summary = workspaceResults(2, shards, names, {
  testFiles: new Map([["packages/app", filesByDigest]]),
  testGroups: new Set(["//packages/app:test"])
})
```

Read `slowTests` for up to four distinct files ranked by the time Vitest
reported for each file on the final attempt. Each entry has a verified
`file`, a zero-based `shard` and a duration in `ms`. A target contributes
at most one file. Durations can overlap. Missing samples, a missing tree
or older receipts leave this list empty. Use `slowest` for the whole target.

Read `failedTests` for a failed verdict. Each entry has a verified `file`,
a zero-based `shard` and the total target time in `ms`. This time can include
other files and retries. The runner emits only a `failedTestKey` fingerprint
from the final Vitest attempt. Older results can lack that fingerprint.

When a retry passes, read `discardedTests` for regular targets and
`discardedGroups` for batches. With a budget, `slowRetry` identifies the
longest over-budget regular target with a verified retry file. Compare
`targetMs` for the whole target with `ms` for its discarded attempt.
A short failure can force a long rerun. The optional `matrix` field gives
the database and one-based case position from the storage test report.
When available, it also shows the category (`assertion`, `timeout` or
`failure`) and elapsed time for that case alone. For example, in
`postgres case 5 of 8 (timeout, 842ms)`, 842ms is already part of the
discarded attempt. A generic failure leaves the cause open. Test titles,
messages and stack traces stay out of the receipt. Older receipts can
identify the file without a case number or diagnostic.

A suffix like `#test/First.test.ts` names the batch. The failing file might
be different. Each group example includes the verified repository-relative
`file`, zero-based `shard` and `ms` spent on the discarded group as a whole.
The reader keeps up to four distinct files with the longest measured
attempts. Missing timers, unrecognized groups and unmatched digests leave
the file unattributed. Never display the suffix as a substitute.

`confinement` ranks entire targets by duration. Older receipts can include a
remembered failure in this group. The full duration includes successful work.
`timeDetail` reports the discarded share of summed target time only when
every confinement row has a timer and aggregate counts agree. The shares
overlap. Neither predicts wall time saved. Missing keys still allow this
diagnosis.

To find work repeated across shards, inspect `repeated`. It counts only
successful executions with the same target label and full build key on
different shards. Each group contributes its runs beyond the first to
`extraRuns`. Both `totalMs` and the largest group's `ms` include the first
execution. These are summed runner times. Shards overlap, and some targets
must run on each host even when keys match. Do not treat the total as time
that a cache would save.

One shard or any successful execution without a valid key leaves `repeated`
undefined. A duplicate target label within one shard invalidates the report.
For partial attempts the counts describe only received shards. No raw label
or key is returned. Set a reviewed display name for common prerequisites.

## Did CI finish in under five minutes?

Use a dedicated time check alongside your ordinary workflow check. In the
configuration above, import `githubWorkflow` from `./Sources.ts`. Define
the source with the full job names from your workflow, including every
matrix variant. Give it your own read-only GitHub transport.

```js
const speed = githubWorkflow(
  {
    id: "speed",
    label: "CI under five minutes",
    owner: "Build team",
    ttlMs: 30_000
  },
  get,
  {
    repository: "example/team",
    file: "ci.yml",
    branch: "main",
    event: "push",
    requiredJobs: ["Build", "Test"],
    budgetSeconds: 300
  }
)
```

Register this source under its own topic. Match its subject against a
trusted branch source to distinguish a previous green run from the current
commit. Refresh the topic before making a release decision.

The clock starts at workflow creation and includes queue time. A run still
open at 300 seconds has missed the target. Overlapping jobs count once.
While a run is open, the timing answer separates the wait for the first
job, elapsed time since that start, and the age of the oldest queued job.
Those intervals can overlap. A queued job's start field cannot prove it
ran. Missing or ambiguous clocks are omitted. A failed run can still
show the last finish when the required job list and timestamps agree.

For a successful first attempt, the last job finish is a lower bound and
the workflow update is an upper bound. A later edit can move that update.
When the bounds straddle the deadline the result stays uncertain. A pass
requires the exact roster, every job successful and the update strictly
before the deadline. A rerun, cancellation, truncated job list or missing
clock cannot certify speed. A failing workflow cannot earn a speed pass.

### Did the selected job pass on every commit?

For a single job without prerequisite jobs, pass the JSON report from
`smithers-ci --job ci.yml:build --commits 10 --json` to the host adapter.
Supply the expected repository, job and revision list independently. Reverse
the lines from `git rev-list --first-parent --max-count=11 HEAD` and require
11 revisions for a ten-commit trial.

```ts
import { replayResults } from "./WorkspaceResults.ts"
const sample = replayResults({ repository: "example/project", job: "ci.yml:build", history }, report)
```

An undefined result means the evidence is missing, inconsistent or outside
this scope. A stopped run can still explain a prefix. Read **pairs** as the
number measured after warmup. **passed** counts complete pairs where both
modes passed. **bothFailed** counts failures in both modes with no reported
disagreement. **disputed** includes conflicting outcomes and reported
mismatches. Skipped steps or omissions can leave pairs unclassified.
**headPassed** describes the last requested pair alone. Check **incomplete**,
**flaky** and **otherJobs** separately. Hits, executed successes and skipped
steps count normal mode only. The adapter does not return raw commands,
failure text, repository names or a speed estimate.
