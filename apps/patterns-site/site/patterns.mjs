import { fanOut, task, use, ask, result, loop, choose, together, input, scheduled, pull, push, checks, verdict, review, report, quiet, parallelWork } from "./pattern-parts.mjs"
import { recipes } from "./recipes.mjs"

const primitives = {
  "Sequence": input("Enter a comma-separated set of filters for a query string.",
    use("Normalize tags", "Trim, lowercase and deduplicate the tags in first-seen order."),
    result("Encode query", "Encode only the normalized tags as repeated tag parameters.")),
  "Parallel": input("Supply three independent text inputs as A, B and C.",
    together("Compute SHA-256", {
      A: use("Digest A", "Hash the first UTF-8 string."),
      B: use("Digest B", "Hash the second UTF-8 string."),
      C: use("Digest C", "Hash the third UTF-8 string.")
    }, "Wait for all three digests."),
    result("Checksum manifest", "List every SHA-256 digest in source order.")),
  "Branch": input("Supply a calendar date in YYYY-MM-DD format.",
    choose("Valid date?", "Does this exact day exist on the UTC calendar?", {
      Yes: result("Format date", "Write the date with its weekday in English."),
      No: result("Return errors", "Explain whether the syntax or the calendar day is invalid.")
    })),
  "Loop": input("Enter a draft and a positive word limit.",
    loop("Trim draft", "Stop once the word count is within the limit.", [
      use("Revise and count", "Remove one standalone filler word (really, just, very or basically) if needed. Count again.")
    ], 3),
    result("Final draft", "Show the edited draft, word count and whether it meets the limit.")),
  "Human approval": input("Propose a note to save in this browser.",
    use("Prepare review", "Pin this note to a new execution and wait for a decision."),
    ask("Replace the saved note with this exact text? You can delete it later. Denying keeps any previous note."),
    result("Local note", "Save only after confirmation. Record the decision and optional comment.")),
  "Human task": input("Enter a short issue description for triage.",
    use("Open task", "Save the issue and park on a typed human task."),
    use("Triage form", "Ask for an owner, priority and whole hours. Reject invalid answers."),
    result("Triage record", "Return the validated fields with the original issue.")),
  "Wait for signal": input("Choose an event topic for this run.",
    use("Subscribe", "Store the topic and execution ID in this browser and suspend on the signal."),
    use("Signal inbox", "Wait for the first matching event from this tab or another tab on this origin."),
    result("Resume", "Resolve the matching wait point and return its message.")),
  "Retry with backoff": input("Append a keyed journal entry while another writer is finishing the header.",
    loop("Retry", "Stop when the entry is written, invalid, out of attempts or out of time.", [
      use("Append entry", "Try to acquire the stream. On contention, keep the same ID and double the delay from 25 ms.")
    ], 5),
    result("Journal", "Show the actual newline-delimited JSON or the reason the write stopped.")),
  "Timeout and fallback": input("Compare two strings within a time budget in milliseconds.",
    choose("Finished in time?", "Compute Levenshtein distance in batches. Discard the scratch rows if the deadline expires.", {
      Yes: result("Exact distance", "Report the minimum number of single-character edits."),
      No: result("Fallback", "After cancellation, report safe bounds using length and position differences.")
    })),
  "Event trigger": push(task("Process event", "Read the verified push payload and identify changed targets."), report()),
  "Scheduled trigger": scheduled("Prepare a weekly activity summary.", [
    task("Summarize", "Summarize the supplied activity for this week."), result("Update", "Return a dated update with highlights and next steps.")
  ], "5"),
  "Subflow": input("Estimate reading time using the registered word-count flow.",
    use("Build payload", "Validate the request and send only the article text to the child."),
    use("Word count", "Start a separate Smithers execution and count Unicode words."),
    result("Reading time", "Use the recorded count and reading speed to calculate the time in seconds.")),
  "Isolated worktree": input("A repository, a base revision and three independent edits.",
    task("Plan", "Assign non-overlapping paths to three worktrees."),
    parallelWork("Isolated changes", ["Lane A", "Lane B", "Lane C"], "Work only in a private checkout of the base and return a patch for your assigned paths."),
    result("Patch set", "Check for conflicts and present the patches in integration order for review.")),
  "Continue-as-new": input("Total up to 16 shipment records. Repeated IDs must have the same unit count.",
    loop("Continue as new", "Finish this execution and hand off the cursor and totals until the queue is empty.", [
      use("Process batch", "Read the next two shipments. Carry completed IDs forward and skip repeats.")
    ], 8),
    result("Inventory", "Return unique shipments, total units and the number of repeated records.")),
  "Try / Catch / Finally": input("Enter percent-encoded text to decode.",
    use("Try and recover", "Read a stream and decode its text. If an escape is malformed, keep the original."),
    result("Finally", "Release the reader on every exit and verify the stream is unlocked.")),
  "Optional step": input("Enter text, optionally a JSON document.",
    use("Measure and inspect", "Measure the UTF-8 bytes. Isolate the JSON parser so invalid syntax cannot erase the measurement."),
    result("Continue", "Report the byte count with either a JSON summary or a parser diagnostic.")),
  "Durable timer": input("Set a reminder in seconds. This browser saves the UTC deadline.",
    use("Prepare wait", "Record a unique run and an absolute deadline before starting."),
    use("Smithers timer", "Suspend until the recorded time. On reopening, resume the original deadline."),
    result("Reminder", "Return the message only once the deadline has passed.")),
  "Sandboxed execution": input("A scoped job and the sandbox policy.",
    use("Sandbox", "Run the job inside an isolated sandbox with only the approved inputs."),
    task("Inspect artifacts", "Review the returned patches and logs for scope and correctness."), report()),
  "Durable memory": input("Choose docs, news or journal and enter a draft.",
    use("Recall", "Read the longest draft length from this notebook on this host."),
    use("Count words", "Measure the new draft and compare it with the previous best."),
    result("Retain", "Keep the higher count. The memory store saves no draft text.")),
  "Budget propagation": input("A model, token, spend and time budget and two tasks.",
    task("Allocate", "Split the limits across both tasks. Require host enforcement before dispatch."),
    parallelWork("Budgeted work", ["Task A", "Task B"], "Complete your part within its assigned limits and report actual usage."),
    result("Usage", "Compare total usage to the limits and flag incomplete work.")),
  "Idempotent side effects": input("Enter an ID, HTTPS URL and save or undo.",
    use("Derive key", "Use a stable key for this request. A new URL needs a new ID."),
    use("Mutation host", "Save the bookmark once. Undo removes it and records the reversal."),
    result("Receipt", "Show the stored bookmark or the recorded reversal.")),
  "Stage caching": input("A pure analysis and its source inputs.",
    use("Cache", "Look up the hash of the inputs, parameters and analysis version."),
    choose("Cache hit?", "Is a complete matching result available?", {
      Yes: task("Reuse", "Read the cached analysis."), No: [task("Analyze", "Run the pure analysis."), use("Cache", "Store the analysis under the computed hash.")]
    }), report()),
  "Checkpoint fork & replay": input("A run ID, checkpoint and two alternate continuations.",
    use("Checkpoint", "Load the recorded frame without modifying the original."),
    parallelWork("Replay", ["Replay A", "Replay B"], "Apply the matching continuation in a separate fork of the frame."),
    result("Compare", "Compare the outcomes, costs and changed artifacts.")),
  "Workflow": input("A named goal, payload and expected result shape.",
    task("Validate input", "Check that the payload satisfies the goal's requirements."),
    task("Run steps", "Perform the requested work and verify the result."), result("Outputs", "Return the result in the declared shape.")),
  "Task": input("Supply a six-digit hexadecimal color beginning with #.",
    use("Decode color", "Read each byte into a validated red, green and blue field."),
    result("Typed output", "Serialize the typed RGB object as JSON.")),
  "Workflow-owned UI": input("Live run state and controls to expose.",
    task("Describe panel", "Choose status fields and allowed controls for this run."),
    result("Browser view", "Produce the run's read-only HTML status panel and control declarations.")),
  "Race (first to settle)": input("Compress the same text three ways. The first outcome wins.",
    together("Race branches", {
      gzip: use("CompressionStream", "Compress the input with gzip.", "gzip"),
      deflate: use("CompressionStream", "Compress the input with deflate.", "deflate"),
      raw: use("CompressionStream", "Compress the input with deflate-raw.", "deflate-raw")
    }, "Take the first settlement, including failure. Interrupt remaining work."),
    result("Winner", "Return the winning format, byte count and Base64 data.")),
  "Hedging (first to succeed)": input("Paste the Base64 archive from Race or try this sample.",
    together("Hedged attempts", {
      gzip: use("Decoder", "Decode the archive as gzip.", "gzip"),
      deflate: use("Decoder", "Decode the archive as zlib-wrapped deflate.", "deflate"),
      raw: use("Decoder", "Decode the archive as raw deflate.", "deflate-raw")
    }, "Keep the first successful UTF-8 decode within 3072 bytes. Stop the remaining attempts."),
    result("First success", "Return the recovered text verbatim.")),
  "Quorum (k-of-n join)": input("Provide a millisecond limit and three sets of observed latencies.",
    together("Quorum lanes", {
      A: use("p95", "Check the nearest-rank p95 of A against limitMs.", "Sample A"),
      B: use("p95", "Check the nearest-rank p95 of B against limitMs.", "Sample B"),
      C: use("p95", "Check the nearest-rank p95 of C against limitMs.", "Sample C")
    }, "Settle on two passing sets. Stop if two fail."),
    result("Quorum result", "Report the two qualifying readings and sample counts.")),
  "Priority & concurrency scheduling": input("Ready work items with priorities and concurrency caps.",
    task("Schedule", "Order items by lexical priority while capping concurrent step and agent slots."),
    parallelWork("Scheduled lanes", ["High", "Normal"], "Execute only the items assigned to your priority lane within the concurrency cap."), report()),
  "Durable deferred": input("Work that must wait for an asynchronous external completion.",
    use("Mint token", "Create a typed durable deferred token and share it with the external responder."),
    use("Wait deferred", "Park durably until the token is completed or failed."),
    result("Resume", "Continue with the validated payload delivered to the deferred token.")),
  "Durable queue": input("Typed jobs to process asynchronously on background workers.",
    use("Enqueue", "Offer the jobs to the persisted queue and record their deferred tokens."),
    parallelWork("Workers", ["Worker A", "Worker B"], "Drain claimed queue items with crash-safe redelivery."),
    result("Replies", "Collect each job's completed result from its deferred token.")),
  "External job": input("A long-running external build or remote job specification.",
    use("Start job", "Start the external process and record its durable job handle."),
    loop("Probe job", "The external job reports completed or failed.", [use("Probe status", "Check job status once under exponential backoff.")], 5),
    use("Collect", "Fetch the finished job's artifacts and exit summary."), report()),
  "Structured cancellation & OnCancel": input("An active run with attached children and external resources.",
    use("Cancel tree", "Propagate cancellation to attached child runs and reap spawned process groups."),
    use("OnCancel", "Execute durable cleanup and rollback handlers across restarts."),
    result("Cancelled", "Report every cancelled child, reaped process and completed cleanup.")),
  "Detached child flow": input("A background child workflow that should outlive its parent.",
    use("Spawn detached", "Launch the child flow with a detach policy and record its run ID."),
    result("Parent handoff", "Return the child run ID so a later step or restart can collect its typed result.")),
  "Retry from step": input("A settled run ID and the target step to re-run.",
    use("Replay prefix", "Load recorded outputs for every step before the target step without mutating the source run."),
    task("Re-execute step", "Run from the target step onward with updated inputs or fixes."), report()),
  "Time-travel rewind": input("A parked run ID and target checkpoint frame.",
    use("Assess effects", "Inspect recorded effects after the target frame across the effect boundary."),
    use("Compensate", "Run compensating handlers in reverse order and restore workspace state."),
    result("Rewound", "Archive the discarded suffix and report the clean resume point.")),
  "Exactly-once external write": input("An external mutation and deterministic content identity.",
    use("Find effect", "Look up whether an effect with the derived key already exists upstream."),
    choose("Already applied?", "Was a matching upstream record found?", {
      Yes: result("Adopt receipt", "Adopt the existing upstream receipt without re-running the mutation."),
      No: [use("Perform write", "Execute the mutation once under the derived key and store its receipt."), report()]
    })),
  "Stall breaker": input("An iterative goal and progress fingerprint criteria.",
    loop("Make progress", "The goal passes or consecutive rounds stop changing the fingerprint.", [
      task("Advance", "Apply one focused change toward the goal."),
      task("Check progress", "Compare workspace diff, failing checks and output hash against the prior round.")
    ], 5),
    choose("Stalled?", "Did consecutive rounds fail to move the progress fingerprint?", {
      Yes: ask("The loop stalled without progress. Approve a new direction or stop."),
      No: verdict()
    })),
  "Quota-aware parking": input("A model task and provider quota policy.",
    loop("Wait for quota", "The model call succeeds or hits a non-quota error.", [
      use("Model call", "Invoke the model seat and capture any rate-limit reset timestamp."),
      use("Quota park", "On 429 or quota refusal, sleep durably until reset without spending retry budget.")
    ], 5), report()),
  "Live run steering": input("An active mission and human steering inbox.",
    use("Drain inbox", "Read queued human steering messages at the current turn boundary."),
    task("Apply guidance", "Incorporate the latest human guidance into the next step without redoing completed work."), report()),
  "Trigger overlap & catch-up": input("A recurring trigger, overlap rule and catch-up limit.",
    use("Check active", "Inspect whether a prior run from this trigger is still active and count missed schedules."),
    choose("Run now?", "Does the overlap and catch-up policy admit this firing?", {
      Yes: [task("Execute", "Process the admitted trigger payload."), report()],
      No: result("Deferred", "Skip, buffer or supersede according to the configured trigger policy.")
    })),
  "Execution placement & secret isolation": input("A release payload and remote vault host target.",
    task("Prepare locally", "Build and validate the payload without access to production secrets."),
    use("FlowProxy", "Dispatch only the secret-bearing step to the placed vault host over authenticated RPC."),
    result("Receipt", "Return the signed receipt without exposing credentials to the caller.")),
  "Capability ceilings & effect envelopes": input("A task, file globs and resource capability ceiling.",
    task("Narrow scope", "Attenuate the parent capability ceiling to the minimum read/write globs needed."),
    choose("Within ceiling?", "Do all planned effects fit inside the narrowed ceiling?", {
      Yes: [task("Execute", "Perform the work strictly inside the authorized effect envelope."), report()],
      No: result("Blocked", "Refuse execution and list every effect that exceeded the capability ceiling.")
    })),
  "Static plan inspection & diff": input("Two versions of a workflow plan.",
    use("Compile plans", "Compile both workflow bodies into inert keyed DAGs without executing side effects."),
    task("Diff plans", "Identify added, removed and re-keyed steps and any new entries in the effect envelope."),
    result("Plan diff", "Summarize replay impact and newly required capabilities.")),
  "Content-addressed artifacts": input("Large binary or log outputs to pass across steps.",
    use("Publish artifact", "Hash the payload with SHA-256 and store it in the tiered artifact store."),
    result("Artifact ref", "Return the verified digest reference for downstream steps to fetch on demand."))
}

const revise = () => loop("Review and revise", "The independent review passes.", [
  task("Implement", "Produce or revise the requested change using the previous feedback."), review()
])
const optimize = () => loop("Optimize", "The score meets the specified threshold.", [
  task("Generate", "Improve the best candidate using feedback from the previous round."),
  task("Evaluate", "Score against the supplied rubric. Retain the best candidate and explain gaps.", "Judge")
])
const composites = {
  "Oneshot": input("A single goal and required evidence.", task("Complete goal", "Solve the goal in one pass with evidence."), review(), verdict()),
  "Fan-out / fan-in": input("A job that can be split into independent parts.",
    task("Split", "Divide the job into three non-overlapping parts A, B and C."),
    fanOut("Fan out", Object.fromEntries(["A", "B", "C"].map(label =>
      [label, task(label, "Process only partition " + label + ".")])),
    "Reassemble the outputs in order and flag missing parts.")),
  "Map / reduce": input("A collection, a mapping rule and a reducer.",
    task("Partition", "Split the indexed items into three balanced partitions."),
    parallelWork("Map", ["Batch A", "Batch B", "Batch C"], "Apply the same mapping rule once per item in your partition."),
    result("Reduce", "Fold all mapped values using the supplied reducer in original item order.")),
  "Staged pipeline": input("An audience, topic and source material.",
    task("Outline", "Plan a narrative for this audience."), task("Draft", "Write the outline as a complete draft."),
    task("Edit", "Check claims, structure and voice."), result("Publishable copy", "Return the edited text ready for publication.")),
  "Classifier switchboard": input("One incoming message.",
    choose("Classify", "Choose the single best domain for this message.", {
      Bug: task("Reproduce", "Extract reproduction steps and the expected outcome."),
      Sales: task("Reply", "Draft a sales response addressing the inquiry."),
      Support: task("Resolve", "Answer using approved support material."),
      Other: result("Queue", "Prepare a handoff with unresolved questions.")
    })),
  "Planner / executor": input("A goal and constraints.", task("Plan", "Decompose the goal into ordered tasks with acceptance criteria.", "Planner"),
    task("Execute", "Complete each planned task and verify its acceptance criteria.", "Executor"), report()),
  "Supervisor / workers": input("A goal and allowed worker roles.",
    task("Assign", "Define three independent assignments and their acceptance criteria.", "Supervisor"),
    parallelWork("Workers", ["Worker A", "Worker B", "Worker C"], "Complete your assignment with evidence."),
    task("Inspect", "Evaluate the results and identify unfulfilled requirements.", "Supervisor")),
  "Delegation chain": input("A goal and the permitted delegation depth.",
    task("Scope", "Refine the goal and split off hard requirements."), task("Plan", "Plan the work within the depth limit."),
    review(), task("Execute", "Use the smallest qualified tier and escalate only unresolved parts within budget.")),
  "Escalation chain": input("A request and success criteria.",
    task("First attempt", "Try the low-cost approach and check the success criteria."),
    choose("Solved?", "Are the criteria met?", {
      Yes: report(), No: [task("Specialist", "Rework the unsolved parts using deeper reasoning."), review(),
        choose("Still blocked?", "Is the review negative?", { Yes: ask("Ask a person how to proceed."), No: report() })]
    })),
  "Panel": input("A proposal for independent review.", together("Expert panel", {
    Safety: task("Safety review", "Assess the proposed safeguards and handling of sensitive data."),
    Quality: task("Quality review", "Consider correctness and maintainability."),
    Performance: task("Performance", "Identify costs and measurement gaps.")
  }), task("Moderate", "Synthesize the three reviews and prioritize concrete recommendations.", "Moderator")),
  "Debate / judge": input("A disputed claim and evidence.", together("Debate", {
    For: task("Position A", "Build the strongest supported case for the claim."),
    Against: task("Position B", "Build the strongest supported case against it.")
  }), task("Judge", "Weigh the evidence independently and state a conclusion with uncertainty.", "Judge")),
  "Review / revise loop": input("A deliverable and its acceptance criteria.", revise(), verdict()),
  "Research / synthesize": input("A research question and sources.", parallelWork("Gather evidence",
    ["Primary", "Independent", "Counterpoint"], "Extract relevant evidence from the requested perspective. Cite the source of each claim."),
    result("Synthesize", "Answer with citations, conflicts and gaps.")),
  "Ralph loop": input("One standing goal and a completion check.",
    loop("Check and fix", "The completion check passes.", [task("Fix", "Make the smallest change that advances the same goal."), review()], 5), verdict()),
  "Convergence loop": input("A metric, target and candidate.",
    loop("Converge", "A fresh measurement reaches the target.", [use("Measure", "Measure the candidate against the metric."),
      task("Improve", "Adjust one factor if needed and request a fresh measurement."), use("Measure", "Measure the new candidate.")]), report()),
  "Poll until gate": input("A readiness condition and polling interval.",
    loop("Wait for readiness", "The service reports ready.", [use("Status", "Check readiness once and honor the polling interval before another check.")], 5), verdict()),
  "Kanban": input("Backlog items and column limits.", task("Select card", "Claim the next eligible item within the work-in-progress limits."),
    revise(), result("Update board", "Report done or blocked and the next allowed transition.")),
  "Milestone gates": input("Two milestones and acceptance checks.",
    task("Milestone 1", "Complete the first milestone and show its checks."), ask("Approve the first milestone before proceeding."),
    task("Milestone 2", "Complete the second milestone and show its checks."), ask("Approve the completed deliverable."), report()),
  "Merge queue": input("Three independent change requests.",
    parallelWork("Prepare changes", ["Lane A", "Lane B", "Lane C"], "Prepare a verified patch on an isolated base."),
    task("Serialize", "Order the changes, revalidate each against its predecessor and hold conflicts."),
    result("Merge plan", "Provide the reviewed order and checks for a human maintainer.")),
  "Audit sweep": input("An inventory and policy checklist.", task("Inventory", "Enumerate every in-scope item."),
    task("Categorize", "Compare each item to the supplied checklist."), task("Prioritize", "Group exceptions by impact and owner."), report()),
  "Migration": input("A source, target format and constraints.", task("Plan", "Map fields and define rollback steps."),
    task("Transform", "Convert a copy to the target format."), task("Validate", "Compare counts, invariants and compatibility."), report()),
  "Refactor pass": input("Code and a refactoring goal.", task("Analyze", "Identify public behavior and tests to preserve."),
    task("Plan", "Choose small reversible edits."), task("Refactor", "Produce a minimal behavior-preserving patch."), checks(), verdict()),
  "Scaffold": input("Project specification.", task("Plan", "List the required files and interfaces."), task("Generate", "Draft the files with runnable examples."), review()),
  "ETL": input("Source, mapping and authorized destination.", use("Extract", "Read the requested source records."),
    task("Transform", "Apply the field mapping and validate each record."), use("Load", "Load validated records into the approved destination once.")),
  "Typed extraction": input("Text and a schema.", task("Extract", "Extract only supported fields, citing evidence."),
    result("Typed object", "Validate types and return the schema-conformant JSON or list missing fields.")),
  "Schema conformance gate": input("An object and the required schema.",
    loop("Validate schema", "All required fields and types match.", [task("Correct", "Validate the object and repair only supported values.")]),
    choose("Conforms?", "Does the result satisfy the schema?", { Yes: result("Pass", "Return the validated object."), No: result("Flag", "List outstanding errors for a person.") })),
  "Dynamic schema selection": input("A document and possible schemas.", task("Pick schema", "Select the most specific compatible schema and explain why."),
    task("Extract", "Extract only fields from that schema."), result("Validate", "Return typed JSON with the schema identifier.")),
  "Extraction workbench": input("Documents and ground truth.", parallelWork("Extractors", ["Rules", "Examples", "Schema"], "Apply the assigned extraction strategy."),
    task("Compare", "Validate each result against ground truth and recommend an extractor.")),
  "Notability filter": input("An approved command and expected result.", use("Command", "Run the approved check and record output and status."),
    choose("Notable?", "Is there a failure or material change?", { Yes: task("Explain", "Explain the change and likely cause."), No: quiet() })),
  "Shard & adjudicate": input("A diff and relevant checks.", task("Select", "Divide affected checks into three balanced shards."),
    parallelWork("Shards", ["Shard A", "Shard B", "Shard C"], "Run your assigned checks and return evidence."), verdict()),
  "Optimizer loop": input("An initial candidate, scoring rubric and threshold.", optimize(), result("Best", "Return the highest scoring candidate and its score.")),
  "Adaptive retry budget": input("A retry-safe operation and budget.", loop("Bound attempts", "The operation succeeds or the remaining budget is insufficient.", [
    use("Attempt", "Attempt the operation once and collect the status and cost."),
    task("Classify", "Decide whether to stop, back off or switch routes within the remaining budget.")
  ]), verdict()),
  "RAG with citation repair": input("A query and trusted source collections.",
    parallelWork("Evidence", ["Primary", "Secondary"], "Retrieve relevant passages with stable identifiers."),
    loop("Repair citations", "Every material claim has a supporting citation.", [
      task("Draft", "Write or revise the answer using only retrieved evidence."), task("Judge", "Match each claim to a passage and flag weak citations.")
    ]), result("Cited answer", "Return supported claims and list open questions.")),
  "Saga with compensation": input("Ordered authorized transactions and their compensation rules.",
    task("Prepare saga", "Pair every operation with its undo action and idempotency key."),
    use("Transaction host", "Execute in order, stopping on the first failure. Supply completed receipts and outcome."),
    choose("Failed?", "Did any transaction fail?", { Yes: use("Compensation", "Undo completed operations only, in reverse order, and verify."), No: report() })),
  "Check suite": input("A change and project check commands.", checks(), verdict()),
  "Scan-fix-verify": input("Known quality checks and the allowed fixes.", loop("Repair", "The verification run passes.", [
    use("Quality checks", "Collect current diagnostics and partition by file."),
    parallelWork("Apply fixes", ["Group A", "Group B"], "Address the assigned diagnostics only."), use("Verify", "Rerun all original quality checks.")
  ]), verdict()),
  "Drift detector": input("A reference snapshot and current state.", task("Compare", "Normalize and compare snapshots against the tolerance."),
    choose("Drift?", "Are differences material?", { Yes: report(), No: quiet() })),
  "Decision table": input("A health verdict and ordered rules.", choose("Match rule", "Select the first applicable response.", {
    Heal: task("Recovery", "Prepare the approved remediation."), Report: report(), Ask: ask("Request operator guidance.")
  })),
  "Sidecar shadow": input("Score the same input against one expected output. Use trim, tags, lower or recorded results with matching input.", parallelWork("Compare models", ["Primary", "Shadow"], "Answer independently without taking external actions."),
    task("Score", "Compare both scores without promoting the shadow.")),
  "Session fork": input("An investigation and recorded checkpoint.", use("Fork", "Fork two independent continuations at the supplied frame."),
    parallelWork("Alternatives", ["Fix A", "Fix B"], "Develop a distinct fix starting from the inherited state."), review()),
  "Self-authoring delegation": input("An open goal and a delegation budget.", task("Author plan", "Divide the goal into two independent tasks with bounded scope and cost."),
    parallelWork("Execute plan", ["Step A", "Step B"], "Perform the corresponding task without further delegation."), report()),
  "Loop until scored": input("An output target, score threshold and rubric.", optimize(), verdict()),
  "Extract prompt": input("A prompt, cached entry or goals to clarify.", choose("Prompt available?", "Is a supplied or cached prompt usable?", {
    Yes: task("Reuse", "Read the supplied prompt or matching cached entry."), No: loop("Clarify", "The goal and constraints are explicit.", [use("Questions", "Ask a person for the most important missing detail.")])
  }), result("Prompt", "Return a self-contained prompt.")),
  "Monitor / watchdog": input("A run ID and heartbeat policy.", loop("Monitor", "The run reaches a terminal state or needs a person.", [
    use("Heartbeat", "Read current status and time since the last heartbeat."),
    choose("Healthy?", "Is the heartbeat within policy?", { Yes: use("Timer", "Wait for the next allowed check."), No: task("Diagnose", "Recommend the approved recovery or escalation.") })
  ]), report()),
  "Fallback agent pool": input("A job and ordered eligible seats.", loop("Try next seat", "An eligible seat completes the job or the pool is exhausted.",
    [use("Model host", "Select the next healthy seat and attempt the job once. Mark capacity refusals for cooldown.")]), verdict()),
  "Model routing": input("A task with a cost limit.", choose("Size task", "Choose the least costly tier that can meet the requirements.", {
    Trivial: use("Economy model", "Perform the simple task."), Normal: use("Default model", "Perform the standard task."), Hard: use("Frontier model", "Resolve the difficult task within budget.")
  })),
  "Sandwich": input("A specification and acceptance checks.", task("Plan", "Write a precise implementation plan.", "Architect"),
    task("Build", "Apply the plan within budget.", "Builder"), task("Polish", "Check the implementation against the original spec and refine it.", "Architect"), report()),
  "Parallel second opinion": input("A proposed change.", parallelWork("Independent review", ["Reviewer A", "Reviewer B"], "Review independently. Report any timeout as unavailable."),
    task("Weigh findings", "Reconcile the available reviews and note missing perspectives.")),
  "Dynamic discovery": input("A source of work and claim rules.", loop("Discover batches", "No unclaimed work remains.", [
    use("Discover", "Read the next batch of eligible IDs and split into three groups."),
    parallelWork("Workers", ["Group A", "Group B", "Group C"], "Process claimed IDs once, preserving their stable identifiers.")
  ]), report()),
  "Scorers / LLM judge": input("An output, expected schema and timings.", parallelWork("Score", ["Schema", "Latency", "Quality"], "Score the supplied output on your dimension."),
    result("Scores", "Report each score and the evidence behind it.")),
  "Eval suite": input("A registered flow, cases and baseline.", use("Smithers eval", "Run the selected cases through the registered flow."),
    task("Assert", "Compare each score to the baseline and flag regressions."), report()),
  "Risk-classified runbook": input("A runbook step and risk policy.", choose("Classify risk", "Is this step explicitly authorized as low risk?", {
    Safe: use("Runbook", "Perform only the approved safe step."), Risky: [ask("Review the proposed step and risks."), use("Runbook", "Perform the explicitly approved step.")]
  }), report()),
  "Context handoff": input("A long session and outstanding goal.", task("Compact", "Preserve key decisions, evidence, open constraints and next steps in a short brief."),
    use("Fresh session", "Resume the task with only the brief and approved references."), report()),
  "Bounded-concurrency fan-out": input("A priority-ranked worklist and concurrency cap.",
    task("Rank work", "Order items by priority and partition into bounded waves."),
    parallelWork("Bounded wave", ["Wave A", "Wave B"], "Process your assigned items within the configured concurrency limit."),
    result("Joined results", "Aggregate completed waves in priority order and note any remaining backlog.")),
  "Quarantine bulkhead": input("Independent tasks where partial failure must not abort siblings.",
    parallelWork("Isolated lanes", ["Lane A", "Lane B", "Lane C"], "Run independently and return either a typed success or a quarantined error."),
    result("Bulkhead summary", "Separate succeeded lanes from quarantined failures with next actions for each.")),
  "Propose-approve-apply": input("A target resource and desired change.",
    use("Read state", "Inspect the current state before proposing any mutation."),
    task("Propose diff", "Draft the exact minimal change, dry-run checks and rollback steps."),
    ask("Approve this exact proposed change?"),
    use("Apply", "Execute only the approved change and collect its receipt."), report()),
  "Envelope-bounded recursion": input("A decomposable problem and shared fuel, depth and fanout limits.",
    task("Check budget", "Verify remaining depth, fuel and capability ceiling before expanding."),
    choose("Base case?", "Can this node be solved directly or has the depth budget been reached?", {
      Yes: result("Leaf answer", "Solve directly within the current capability envelope."),
      No: [parallelWork("Recurse", ["Child A", "Child B"], "Solve your subproblem under a narrowed fuel and capability envelope."),
        result("Fold", "Combine child answers and report total fuel consumed.")]
    })),
  "Typed fault ladder": input("A failed operation and its structured error tag.",
    choose("Fault class", "Classify the error and pick the deterministic ladder response.", {
      Retry: use("Retry seat", "Retry with backoff or switch to a healthy backup seat."),
      Replan: task("Replan", "Adjust the approach around the dependency or bug failure."),
      Park: ask("Pause for operator guidance on this policy or unrecoverable fault.")
    }), report()),
  "Runaway & stuck guard": input("A long-running workflow and spend, token or duration ceilings.",
    task("Check limits", "Compare live spend, tokens and elapsed time against the configured guardrails."),
    choose("Ceiling tripped?", "Did any budget or stuck-step guardrail fire?", {
      Yes: [task("Freeze facts", "Capture current progress, spend and open steps."),
        ask("Budget or timeout tripped. Approve extra allowance to continue or stop cleanly."), report()],
      No: result("Healthy", "Continue within the active guardrails.")
    })),
  "Code-execution cell loop": input("A complex analytical or engineering task and typed flow catalog.",
    loop("Cell loop", "The completion claim is verified.", [
      task("Author cell", "Write a concise JavaScript cell that invokes declared flows via ctx.call."),
      use("Sandbox REPL", "Execute the cell in the persistent sandbox and record each keyed ctx.call."),
      review()
    ], 5), verdict()),
  "Journaled script chain": input("An open-ended request and authorized flow catalog.",
    loop("Script chain", "The final link reports done.", [
      task("Author link", "Emit one fenced flow script using settled journal results and any steering notes."),
      use("QuickJS runner", "Execute the link with keyed call replay and capability authorization.")
    ], 5), report()),
  "External coding agent delegation": input("A repository task and target coding agent (Claude Code, Codex or ACP).",
    use("Launch agent", "Start the external coding agent as a durable ExternalJob in an isolated workspace."),
    loop("Probe session", "The external agent finishes or parks for input.", [
      use("ACP probe", "Check session heartbeat, checkpoint state and progress.")
    ], 5),
    task("Inspect diff", "Review the produced patch and test output."), report()),
  "Self-crystallizing flows": input("A proven exploratory agent session transcript.",
    task("Extract flow", "Turn the successful cell history into a typed, deterministic workflow definition."),
    use("Write flow", "Commit the generated flow file and refresh the flow registry."),
    review(), verdict()),
  "Fails-before verification": input("A bug fix patch and new regression test.",
    together("Dual-tree check", {
      "Pre-edit tree": use("Pinned base", "Run the new test against the pinned pre-edit tree and confirm it fails."),
      "Patched tree": use("Patched workspace", "Run the same test against the patched tree and confirm it passes.")
    }, "Accept the proof only if the test fails before the fix and passes after."), verdict()),
  "Sandbox fleet fan-out": input("A warmed base sandbox and parallel verification tasks.",
    parallelWork("Forked sandboxes", ["Fork A", "Fork B", "Fork C"], "Run your task inside a forked sandbox under heartbeat supervision."),
    result("Fleet report", "Collect outputs, retry any silently lost sandbox and summarize results.")),
  "Stateful alert probes & inbox": input("A monitored invariant and operator inbox.",
    use("Run probe", "Evaluate the invariant and record a failing or ok probe transition."),
    choose("Failing?", "Is the probe currently failing?", {
      Yes: result("Page once", "Publish or update one deduplicated inbox alert with the first-seen timestamp."),
      No: result("Resolve", "Record ok and clear any active alert for this probe key.")
    })),
  "Prompt optimization & score gate": input("A workflow prompt, eval suite and release thresholds.",
    loop("Optimize prompt", "ScoreGate passes mean, minimum and per-case thresholds.", [
      use("Eval suite", "Run the fixed eval cases against the candidate prompt."),
      task("Refine prompt", "Diagnose the lowest-scoring cases and propose a targeted prompt edit.")
    ], 5), verdict())
}

export function patternFlow(card) {
  const entry = [primitives, composites, recipes].find(group => Object.hasOwn(group, card.name))
  if (!entry) throw new Error("Unknown pattern.")
  return { name: card.name, ...structuredClone(entry[card.name]) }
}
