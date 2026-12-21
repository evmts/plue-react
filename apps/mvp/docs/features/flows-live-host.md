# Run an installed catalog example

This guide covers installed examples. For general drafts and simulated inputs, see [the editor guide](patterns-studio.md). For planned cloud connectors, guided execution, history and evaluations, see [the product direction](../../../../docs/flow-builder/README.md).

While a run is open, follow the active block and expand a step to inspect its output. Save the run before closing the panel if you need the evidence later. A browser program, simulated path and cloud execution provide different evidence. Connecting an agent alone does not move a run to the cloud.

Open [Simple workflow](https://flows.smithers.sh/?pattern=simple-workflow) and choose **Play**.
Enter a name, such as Ada. Select **This browser** and **Start run**.
The greeting is `Hello, Ada.`. Expand Greet for the execution ID.
**Save run** downloads the result, host and execution ID.

The browser downloads the Smithers runtime when you open Play. Once loaded,
the example needs no server, model, account or key. Its engine runs in memory.
Reloading the page discards that engine. Save a receipt before closing the tab.

**Smithers Cloud** uses an existing running Cloud workspace, subject to its
normal billing and access controls. Copy the workspace ID and a delegated
Smithers token from the signed-in workspace's agent connection. Use only a
workspace you trust. The input reaches that workspace as command data.
The Flows worker forwards the bearer token to Smithers for this request.
It does not put the token in the command, draft or receipt. The session
continues until you stop it in [Cloud](https://smithers.sh/cloud).
Stopping playback stops waiting for the result. The remote command has a
25-second limit. A runtime change during deployment can cause a digest
mismatch. Reload the editor and check the workspace before retrying.

Filter by **Core primitives** to find the examples that include their action implementations.
Other drafts can also run in a browser when the host provides their dependencies.
Changing only
the display title keeps the original program and its catalog identity. Editing
instructions or adding blocks switches the draft back to the general
[editor](patterns-studio.md). Dry runs remain previews. The TypeScript
export of the installed example includes the action layer and a `run`
function. The Markdown skill is a set of instructions.

## Reproduce from a workspace with dependencies installed

```sh
cd apps/patterns-site
node build.mjs
printf 'Ada\n' | node run-catalog.mjs simple-workflow
node --test flow.test.mjs links.test.mjs mcp.test.mjs live.test.mjs
node --test browser.test.mjs mcp-browser.test.mjs
```

The browser test disconnects the network after loading the engine and checks
two independent receipts. The runner test uses a local HTTP server and a
separate Node process. It also checks that a different digest blocks execution.
Testing the deployed Cloud boundary separately requires a running workspace.
Verify that **Save run** includes the workspace, a new execution ID, duration
and the same greeting. Never include the token in a screenshot or run report.

## Implementation

[Smithers libraries](../../../../docs/libraries.md) provides the flow,
action, plan and engine APIs. A captured plan runs the same typed program
in both hosts. The Cloud worker accepts an allowlisted ID and validated
data, computes a digest from its own deployed asset, and submits a fixed
Node launcher to the same authorized workspace execution path used by
Smithers CI. The workspace verifies the bundle before importing it.

[Browser receipt](flows-evidence/simple-workflow/run.json) ·
[Desktop](flows-evidence/simple-workflow/browser.png) ·
[Mobile](flows-evidence/simple-workflow/mobile.png) ·
[Cloud setup](flows-evidence/simple-workflow/cloud.png)

## Race three compressors

Open [Race](https://flows.smithers.sh/?pattern=race-first-to-settle) and enter up to
1,024 characters of text. Smithers starts gzip, deflate and raw deflate with
the same UTF-8 input. The first settlement decides the run, including a
failure. The goal is low latency. Compressed size does not decide the winner.

The result includes the format, byte count and Base64 archive. The lane
receipts distinguish interruption from an attempt that already finished.
Leading spaces and trailing newlines count as input. For the CLI, use
`printf %s 'Run the same job three ways.' | node run-catalog.mjs race-first-to-settle`.
The exported program accepts an optional byte limit as its third argument.
A limit of one byte demonstrates a failed race.

[Browser receipt](flows-evidence/race-first-to-settle/run.json) ·
[Desktop](flows-evidence/race-first-to-settle/browser.png) ·
[Mobile](flows-evidence/race-first-to-settle/mobile.png) ·
[Cloud setup](flows-evidence/race-first-to-settle/cloud.png)

## Recover an archive with hedged attempts

Open [Hedging](https://flows.smithers.sh/?pattern=hedging-first-to-succeed).
Use the sample or paste the Base64 line from a Race result. Three decoders
attempt gzip, zlib-wrapped deflate and raw deflate. The first successful
UTF-8 decode wins. A failed attempt leaves its siblings running. If every
decoder fails, the run fails. Output is limited to 3,072 uncompressed bytes.

For a command-line round trip, run these commands after building the site.

```sh
printf %s 'hello' | node run-catalog.mjs race-first-to-settle |
  node -p 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).result.split("\n")[1]' |
  node run-catalog.mjs hedging-first-to-succeed
```

[Browser receipt](flows-evidence/hedging-first-to-succeed/run.json) ·
[Desktop](flows-evidence/hedging-first-to-succeed/browser.png) ·
[Mobile](flows-evidence/hedging-first-to-succeed/mobile.png) ·
[Cloud setup](flows-evidence/hedging-first-to-succeed/cloud.png)

## Decide a latency quorum

Open [Quorum](https://flows.smithers.sh/?pattern=quorum-k-of-n-join).
Paste a JSON object with `limitMs` and three sample arrays named `A`, `B`
and `C`. Each array holds 1–500 nonnegative latency measurements in
milliseconds. The whole input must fit in 4,096 characters.

Each action sorts one array and compares the nearest-rank 95th percentile
with the inclusive limit. The plan returns two qualifying readings as soon
as they are available. Two breaches make a quorum impossible. This example
evaluates supplied measurements and makes no network probes.

```sh
printf %s '{"limitMs":100,"A":[120,80,90],"B":[60,50,75],"C":[90,87,82]}' |
  node run-catalog.mjs quorum-k-of-n-join
```

[Browser receipt](flows-evidence/quorum-k-of-n-join/run.json) ·
[Desktop](flows-evidence/quorum-k-of-n-join/browser.png) ·
[Mobile](flows-evidence/quorum-k-of-n-join/mobile.png) ·
[Cloud setup](flows-evidence/quorum-k-of-n-join/cloud.png)

## [Sequence](https://flows.smithers.sh/?pattern=sequence)

Sequence uses two typed actions. Normalize tags trims, lowercases and deduplicates comma-separated labels. Encode query receives that ordered list and uses URLSearchParams to build a query string. Empty lists stop before encoding. The tests round-trip whitespace, reserved characters, Unicode and repeated labels.

Try `  Flows, C++, flows, R&D` in Play. The expected output is

```text
?tag=flows&tag=c%2B%2B&tag=r%26d
```

[Browser receipt](flows-evidence/sequence/run.json) ·
[Desktop](flows-evidence/sequence/browser.png) ·
[Mobile](flows-evidence/sequence/mobile.png) ·
[Cloud setup](flows-evidence/sequence/cloud.png)

## [Parallel](https://flows.smithers.sh/?pattern=parallel)

Three independent Web Crypto SHA-256 actions run under Node.all. Each lane reports its UTF-8 size and start and end times relative to dispatch. The joined manifest preserves input order, including duplicate content. The export test checks the result against Node crypto and rejects a missing lane.

Try `{"A":"alpha","B":"bravo","C":"charlie"}` in Play. The expected output is

```text
A  8ed3f6ad685b959ead7022518e1af76cd816f8e8ec7ccdda1ed4018e8f2223f8
B  f144a6907dc4284d1f9fe6a7d9b9ff53c02c1d07ba68f24d413d7ff7f757a782
C  b9dd960c1753459a78115d3cb845a57d924b6877e805b08bd01086ccdf34433c
```

[Browser receipt](flows-evidence/parallel/run.json) ·
[Desktop](flows-evidence/parallel/browser.png) ·
[Mobile](flows-evidence/parallel/mobile.png) ·
[Cloud setup](flows-evidence/parallel/cloud.png)

## [Branch](https://flows.smithers.sh/?pattern=branch)

Node.branch evaluates a UTC calendar date and schedules exactly one typed action. A valid date is formatted with its weekday. Invalid syntax and impossible dates get distinct diagnostics. The trace and downloaded receipt identify the selected path. The browser test runs both paths offline and checks that the other action is absent.

Try `2028-02-29` in Play. The expected output is

```text
Tuesday, February 29, 2028
```

[Browser receipt](flows-evidence/branch/run.json) ·
[Desktop](flows-evidence/branch/browser.png) ·
[Mobile](flows-evidence/branch/mobile.png) ·
[Cloud setup](flows-evidence/branch/cloud.png)

## [Loop](https://flows.smithers.sh/?pattern=loop)

Each round removes at most one standalone filler word when the draft exceeds its word limit. The action measures the result and the engine hands the edited draft to the next round via Flow.to. The trace shows every word count. Reaching the three-round cap with an oversized draft reports Limit reached and preserves the draft.

Try `{"draft":"We really just need clearer notes.","limit":4}` in Play. The expected output is

```text
Target met · 4 words
We need clearer notes.
```

[Browser receipt](flows-evidence/loop/run.json) ·
[Desktop](flows-evidence/loop/browser.png) ·
[Mobile](flows-evidence/loop/mobile.png) ·
[Cloud setup](flows-evidence/loop/cloud.png)

## [Task](https://flows.smithers.sh/?pattern=task)

Decode color accepts #RRGGBB and produces a schema-checked object with integer channels between 0 and 255. A downstream action accepts that object and serializes it. The tests cover both boundaries, mixed case, invalid digits, missing bytes and extra alpha data.

Try `#4B73FF` in Play. The expected output is

```text
{"red":75,"green":115,"blue":255}
```

[Browser receipt](flows-evidence/task/run.json) ·
[Desktop](flows-evidence/task/browser.png) ·
[Mobile](flows-evidence/task/mobile.png) ·
[Cloud setup](flows-evidence/task/cloud.png)

## [Optional step](https://flows.smithers.sh/?pattern=optional-step)

A byte counter and an optional JSON inspector run independently. Node.catch handles a typed parser rejection only inside the optional branch. Invalid input still has an exact UTF-8 measurement and a diagnostic. Invalid required payloads fail at the schema boundary.

Try `{"name":"Ada","active":true}` in Play. The expected output is

```text
28 UTF-8 bytes
JSON object · 2 keys
```

[Browser receipt](flows-evidence/optional-step/run.json) ·
[Desktop](flows-evidence/optional-step/browser.png) ·
[Mobile](flows-evidence/optional-step/mobile.png) ·
[Cloud setup](flows-evidence/optional-step/cloud.png)

### CI coverage

The uncached `//apps/patterns-site:links` target runs the catalog, editor, MCP and live program tests. From the repository root, run `node --test apps/patterns-site/{links,flow,mcp,live}.test.mjs` to repeat those checks. Tests compile the runtime in memory and serve it over loopback to the same Node command the Worker sends to Cloud. This verifies execution and bundle integrity locally. Confirm hosted admission separately on the commit's `smithers/ci` status.

When changing a program, run `node apps/patterns-site/build.mjs` and commit the generated source module. A stale export fails CI before a test can rewrite it.

## [Try / Catch / Finally](https://flows.smithers.sh/?pattern=try-catch-finally)

Play reads percent-encoded text from a stream. A typed decoding failure reaches Node.catch, which preserves the original. Effect.acquireUseRelease scopes the reader to the workflow, including interruption. A run only reports cleanup after checking that the lock was released exactly once.

Try `Caf%C3%A9%20%ZZ` in Play. The expected output is

```text
Recovered · kept original: Caf%C3%A9%20%ZZ
Reader released once
```

[Browser receipt](flows-evidence/try-catch-finally/run.json) ·
[Desktop](flows-evidence/try-catch-finally/browser.png) ·
[Mobile](flows-evidence/try-catch-finally/mobile.png) ·
[Cloud setup](flows-evidence/try-catch-finally/cloud.png)

## [Human approval](https://flows.smithers.sh/?pattern=human-approval)

Smithers parks on a HumanTask confirmation. This browser stores the exact proposal and execution ID in IndexedDB. Review can continue after closing Play or reloading. An approval replaces one local note, while a denial leaves the previous note in place. Concurrent or stale answers cannot overwrite a later review. Smithers Cloud replays the same parked task with the decision before the browser commits a note.

Choose Play, then Review note. Add a comment and choose Approve and save. Run again to review a replacement, deny it and check that the prior note remains. Delete local record clears the note and the latest decision. Pending proposals stay in this browser until resolved. Only use sample data on a shared device.

With Cloud selected, the browser parks the task locally first. After a decision, the workspace runs the same task under the original execution ID and answers it. Only the browser has access to the note. The CLI and exported TypeScript produce the decision receipt without modifying browser storage.

```sh
node --input-type=module <<'JS'
import { runCatalog } from "./site/smithers-runtime.mjs"
const text = "Friday release notes are ready for review."
const execute = data => runCatalog("human-approval", JSON.stringify(data))
const { executionId, result } = await execute({ text })
const { digest, status } = JSON.parse(result)
console.log(executionId, status)
console.log(await execute({ text, decision: { executionId, digest, approved: false, comment: "Please revise" } }))
JS
```

[Pending review](flows-evidence/human-approval/pending.png)

[Browser receipt](flows-evidence/human-approval/run.json) ·
[Desktop](flows-evidence/human-approval/browser.png) ·
[Mobile](flows-evidence/human-approval/mobile.png) ·
[Cloud setup](flows-evidence/human-approval/cloud.png)

## [Human task](https://flows.smithers.sh/?pattern=human-task)

Smithers pauses on a JSON HumanTask. Play builds an issue triage form from the task schema, checks each submission locally, and keeps invalid answers in the form for correction. The pending issue and execution ID survive reload in IndexedDB. On submission the selected host replays the same question, resolves its exact token and returns a typed triage record. The response remains in the receipt and does not update an external tracker.

Start with “Investigate checkout delays”. Enter Ada, high priority and zero hours. Correct the invalid estimate to four hours to produce a JSON receipt. Only the issue and task identity persist while waiting. Stop and reopen Play to resume or discard an unresolved task. Use sample data on a shared device.

```sh
node --input-type=module <<'JS'
import { runCatalog } from "./site/smithers-runtime.mjs"
const text = "Investigate checkout delays"
const execute = submission => runCatalog("human-task", JSON.stringify({ text, submission }))
const { executionId, result } = await execute()
const { digest, status } = JSON.parse(result)
console.log(executionId, status)
const answer = { owner: "Ada", priority: "high", hours: 4 }
console.log((await execute({ executionId, digest, answer })).result)
JS
```

[Validation feedback](flows-evidence/human-task/pending.png)

[Browser receipt](flows-evidence/human-task/run.json) ·
[Desktop](flows-evidence/human-task/browser.png) ·
[Mobile](flows-evidence/human-task/mobile.png) ·
[Cloud setup](flows-evidence/human-task/cloud.png)

## [Wait for signal](https://flows.smithers.sh/?pattern=wait-for-signal)

The Smithers workflow suspends on a named WaitFor action. IndexedDB keeps the execution ID, topic and first matching message across reloads. A second tab on the same origin can deliver the event. BroadcastChannel wakes open listeners without polling. On resume, the selected host reconstructs the wait point and resolves its DurableDeferred. Wrong topics, stale IDs and duplicate deliveries are rejected.

Choose Play, start a wait on `build.ready` and send “Release candidate 42”. Alternatively, in another tab on the same origin, import `deliverSignal` from `./signal-inbox.mjs` and call it with `{ executionId, topic, message }` using the displayed ID. This example trusts the browser origin. It accepts no public webhooks.

The browser holds one outstanding subscription until completion or discard. Closing the tab leaves it open. The selected host reads the matching signal on resume. The CLI demonstrates the two engine phases without the browser inbox.

```sh
node --input-type=module <<'JS'
import { runCatalog } from "./site/smithers-runtime.mjs"
const text = "build.ready"
const execute = delivery => runCatalog("wait-for-signal", JSON.stringify({ text, delivery }))
const { executionId, result } = await execute()
const { digest, status } = JSON.parse(result)
console.log(executionId, status)
console.log((await execute({ executionId, digest, topic: text, message: "Release candidate 42" })).result)
JS
```

[Pending signal](flows-evidence/wait-for-signal/pending.png)

[Browser receipt](flows-evidence/wait-for-signal/run.json) ·
[Desktop](flows-evidence/wait-for-signal/browser.png) ·
[Mobile](flows-evidence/wait-for-signal/mobile.png) ·
[Cloud setup](flows-evidence/wait-for-signal/cloud.png)

## [Retry with backoff](https://flows.smithers.sh/?pattern=retry-with-backoff)

A header writer holds a per-run journal stream for a 50 ms flush window. A second writer appends a keyed JSON record. Only a busy stream retries. Each receipt records the ID and measured time of every attempt, including budget and deadline exits. A blank entry stops on the first attempt. The journal lives in memory and the downloaded receipt keeps the result.

Try `{"id":"r42","entry":"Ready to deploy","attempts":4,"deadlineMs":1500}` in Play. The expected output is

```text
{"version":1}
{"id":"r42","entry":"Ready to deploy"}
```

[Browser receipt](flows-evidence/retry-with-backoff/run.json) ·
[Desktop](flows-evidence/retry-with-backoff/browser.png) ·
[Mobile](flows-evidence/retry-with-backoff/mobile.png) ·
[Cloud setup](flows-evidence/retry-with-backoff/cloud.png)

## [Timeout and fallback](https://flows.smithers.sh/?pattern=timeout-and-fallback)

The primary calculates Levenshtein distance over Unicode code points and yields every 16 rows. A timed-out comparison drops both scratch rows before Node.catch invokes a read-only fallback. Length difference and positional replacements give lower and upper bounds. Try kitten and sitting with a 500 ms budget for an exact distance of 3.

Try `{"from":"The quick brown fox jumps over the lazy dog","to":"The quick red fox jumps over the lazy dog","deadlineMs":1}` in Play. The expected output is

```text
Timed out · comparison stopped
Edit distance between 2 and 33
```

[Browser receipt](flows-evidence/timeout-and-fallback/run.json) ·
[Desktop](flows-evidence/timeout-and-fallback/browser.png) ·
[Mobile](flows-evidence/timeout-and-fallback/mobile.png) ·
[Cloud setup](flows-evidence/timeout-and-fallback/cloud.png)

## [Subflow](https://flows.smithers.sh/?pattern=subflow)

The reading time flow sends only article text to a registered word-count child. The child returns its own execution ID and a Unicode word count. The parent uses its private reading speed to compute the estimate. Replaying the parent in the same memory engine must return the original result with one count action. Each new Play starts a fresh engine.

Try `{"child":"word-count","text":"One small step for a new reader.","wordsPerMinute":120}` in Play. The expected output is

```text
7 words · 4 seconds
```

[Browser receipt](flows-evidence/subflow/run.json) ·
[Desktop](flows-evidence/subflow/browser.png) ·
[Mobile](flows-evidence/subflow/mobile.png) ·
[Cloud setup](flows-evidence/subflow/cloud.png)

## [Continue-as-new](https://flows.smithers.sh/?pattern=continue-as-new)

The flow processes two shipment records per execution. Flow.to closes that round and starts another with a smaller pending list, an updated cursor, the completed IDs and the total. Every receipt lists the real execution IDs and intermediate totals. Matching duplicates count once. Conflicting unit counts are refused before dispatch. The memory engine retains the lineage for this run only.

Try `[{"id":"A","units":8},{"id":"B","units":4},{"id":"A","units":8},{"id":"C","units":2}]` in Play. The expected output is

```text
14 units · 3 unique shipments · 1 duplicate
```

[Browser receipt](flows-evidence/continue-as-new/run.json) ·
[Desktop](flows-evidence/continue-as-new/browser.png) ·
[Mobile](flows-evidence/continue-as-new/mobile.png) ·
[Cloud setup](flows-evidence/continue-as-new/cloud.png)

## [Durable timer](https://flows.smithers.sh/?pattern=durable-timer)

Play saves one reminder in IndexedDB before running Sleep.action against its absolute UTC deadline. Closing the tab leaves the wait resumable. Reopen the example and select Resume timer to continue with the same ID and deadline. If the deadline passed while the page was closed, the reminder runs on resume. This example does not wake a closed browser. Local waits support 1 to 86,400 seconds. Select Smithers Cloud for a wait of up to 15 seconds, including the remaining time of a saved timer, so the execution fits the bounded workspace command. Stop keeps the pending timer. Use Discard timer to delete it. Two tabs cannot hold the same timer lock.

Try `{"seconds":1,"message":"Take a break."}` in Play. The expected output is

```text
Take a break.
```

[Browser receipt](flows-evidence/durable-timer/run.json) ·
[Desktop](flows-evidence/durable-timer/browser.png) ·
[Mobile](flows-evidence/durable-timer/mobile.png) ·
[Cloud setup](flows-evidence/durable-timer/cloud.png)

[Waiting state](flows-evidence/durable-timer/pending.png)

## [Durable memory](https://flows.smithers.sh/?pattern=durable-memory)

Three typed actions recall the prior record, measure a draft with Intl.Segmenter and retain the best word count. Choose docs, news or journal. A fresh notebook starts empty. Run again with a shorter draft to see the earlier count. Only notebook names and counts enter the memory store. IndexedDB handles browser reloads. Node and Smithers Cloud use .smithers-draft-counts.sqlite in the working directory, so runs must share that directory. A new workspace starts independently. Notebook names separate records within a host and are not an access control. The sample output assumes a fresh notebook.

Try `{"scope":"docs","draft":"One step at a time."}` in Play. The expected output is

```text
docs · 5 words
Previous best · none
Saved best · 5
```

[Browser receipt](flows-evidence/durable-memory/run.json) ·
[Desktop](flows-evidence/durable-memory/browser.png) ·
[Mobile](flows-evidence/durable-memory/mobile.png) ·
[Cloud setup](flows-evidence/durable-memory/cloud.png)

## [Idempotent side effects](https://flows.smithers.sh/?pattern=idempotent-side-effects)

A bookmark write uses the same request key for the Smithers action and the storage transaction. Reusing an ID for a different URL fails. Change save to undo to remove the bookmark and record its reversal. A later save with that ID returns the reversal and cannot restore the deleted bookmark. Choose a new ID to save it again. This example keeps its own bookmark list. It never opens the URL. Browser data lives in IndexedDB. On Node and in a Cloud workspace, the database is .smithers-bookmarks.sqlite in the working directory. Use public HTTPS addresses because the receipt retains the normalized URL even after removal.

Try `{"id":"guide","url":"https://smithers.sh/","action":"save"}` in Play. The expected output is

```text
bookmark/guide · saved
https://smithers.sh/
```

[Browser receipt](flows-evidence/idempotent-side-effects/run.json) ·
[Desktop](flows-evidence/idempotent-side-effects/browser.png) ·
[Mobile](flows-evidence/idempotent-side-effects/mobile.png) ·
[Cloud setup](flows-evidence/idempotent-side-effects/cloud.png)
