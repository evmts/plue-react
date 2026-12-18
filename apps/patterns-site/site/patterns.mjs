import { task, use, ask, result, loop, choose, together, input, scheduled, pull, push, checks, verdict, review, report, quiet, parallelWork } from "./pattern-parts.mjs"
import { recipes } from "./recipes.mjs"

const primitives = {
  "Sequence": input("A goal, material to work on and success criteria.",
    task("Work", "Apply the requested transformation, keeping all required constraints."),
    result("Finish", "Return the transformed material and show how it meets the criteria.")),
  "Parallel": input("A job with three independent assignments.",
    parallelWork("Parallel work", ["Worker A", "Worker B", "Worker C"], "Complete the corresponding assignment independently."), report()),
  "Branch": input("An item to process and the validation rules.",
    choose("Valid input?", "Does the item satisfy every validation rule?", {
      Yes: task("Process item", "Process the validated item according to the request."),
      No: result("Return errors", "List invalid fields and the correction needed for each.")
    })),
  "Loop": input("An initial draft and a definition of done.",
    loop("Improve draft", "The review passes.", [task("Revise", "Address the outstanding feedback in the draft."), review()]), verdict()),
  "Human approval": input("A proposed operation and its scope.",
    task("Prepare", "Show the exact intended changes, consequences and reversal plan."),
    ask("Approve this exact operation? On denial, leave everything unchanged."),
    use("Approved operation", "Perform only the approved change and return its receipt.")),
  "Human task": input("A task and its expected JSON schema.",
    task("Prepare form", "List fields to fill and their expected types."), use("Human form", "Wait for the person's completed JSON form."),
    task("Validate form", "Validate the submitted fields against the schema. Report errors or return the valid object.")),
  "Wait for signal": input("The expected event type and correlation ID.",
    task("Pause", "Record the current state and required signal."),
    use("Signal inbox", "Wait for the verified matching event. Do not poll."),
    result("Resume", "Resume with the saved state and the received event.")),
  "Retry with backoff": input("An idempotent operation, retry budget and deadline.",
    loop("Retry", "The operation succeeds, the deadline passes or the failure is permanent.", [
      use("Operation", "Attempt once with the same idempotency key and collect the result."),
      task("Check outcome", "Classify the result. For a transient failure, request exponential backoff within the deadline before retrying.")
    ]), verdict()),
  "Timeout and fallback": input("A primary operation, time limit and approved fallback.",
    use("Primary", "Attempt the primary operation with the supplied deadline. Return its outcome, including timeout."),
    choose("Completed?", "Did the operation succeed before the deadline?", {
      Yes: result("Result", "Return the primary result."), No: use("Fallback", "Check for partial effects first. Use the approved alternative only if safe.")
    })),
  "Event trigger": push(task("Process event", "Read the verified push payload and identify changed targets."), report()),
  "Scheduled trigger": scheduled("Prepare a weekly activity summary.", [
    task("Summarize", "Summarize the supplied activity for this week."), result("Update", "Return a dated update with highlights and next steps.")
  ], "5"),
  "Subflow": input("A parent request and the name of a registered child flow.",
    task("Build payload", "Extract only the declared child inputs."),
    use("Child flow", "Invoke the named child via Smithers. Wait for the recorded result."),
    task("Resume parent", "Use the child's typed result to finish the parent request.")),
  "Isolated worktree": input("A repository, a base revision and three independent edits.",
    task("Plan", "Assign non-overlapping paths to three worktrees."),
    parallelWork("Isolated changes", ["Lane A", "Lane B", "Lane C"], "Work only in a private checkout of the base and return a patch for your assigned paths."),
    result("Patch set", "Check for conflicts and present the patches in integration order for review.")),
  "Continue-as-new": input("The current run and its remaining work.",
    task("Carry state", "Summarize completed IDs, open work and the next cursor."),
    use("Smithers", "Close the old run and continue once with that state. Preserve completed work.")),
  "Try / Catch / Finally": input("A fallible operation and its cleanup requirements.",
    use("Operation", "Attempt the work and capture either success or the error as data."),
    choose("Outcome", "Did the operation finish cleanly?", {
      Success: task("Keep result", "Retain the successful result."), Error: task("Catch", "Record the error and apply the authorized recovery policy.")
    }), use("Cleanup", "Release any acquired resources for either outcome."), report()),
  "Optional step": input("A required task and an optional check.",
    task("Required work", "Complete the required task."),
    use("Optional check", "Collect the optional finding or an unavailable status. Preserve the required output."),
    result("Continue", "Return the required output and any optional notes.")),
  "Durable timer": input("A duration or wake-up time and a continuation.",
    task("Prepare wait", "Normalize the wake-up time to UTC."),
    use("Smithers timer", "Schedule a durable wait and supply the receipt on wake-up."),
    task("Resume", "Apply the continuation only after the requested time.")),
  "Sandboxed execution": input("A scoped job and the sandbox policy.",
    use("Sandbox", "Run the job inside an isolated sandbox with only the approved inputs."),
    task("Inspect artifacts", "Review the returned patches and logs for scope and correctness."), report()),
  "Durable memory": input("A task and its authorized memory scope.",
    use("Recall", "Read relevant facts from this scope."), task("Work", "Use those facts to complete the task."),
    use("Retain", "Save only verified reusable facts in the same scope.")),
  "Budget propagation": input("A model, token, spend and time budget and two tasks.",
    task("Allocate", "Split the limits across both tasks. Require host enforcement before dispatch."),
    parallelWork("Budgeted work", ["Task A", "Task B"], "Complete your part within its assigned limits and report actual usage."),
    result("Usage", "Compare total usage to the limits and flag incomplete work.")),
  "Idempotent side effects": input("An authorized operation and a stable request ID.",
    task("Derive key", "Derive one key from the request ID and operation and record its compensation."),
    use("Mutation host", "Reuse the prior receipt if present. Otherwise apply once under the key and store its receipt."), report()),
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
  "Task": input("A prompt and an output schema.", task("Agent", "Complete the supplied prompt."),
    result("Typed output", "Validate the result against the supplied schema and return it as JSON.")),
  "Workflow-owned UI": input("Live run state and controls to expose.",
    task("Describe panel", "Choose status fields and allowed controls for this run."),
    result("Browser view", "Produce the run's read-only HTML status panel and control declarations."))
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
    parallelWork("Fan out", ["A", "B", "C"], "Process only your partition."),
    result("Merge", "Reassemble the outputs in order and flag missing parts.")),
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
  "Sidecar shadow": input("The live request and scoring rubric.", parallelWork("Compare models", ["Primary", "Shadow"], "Answer independently without taking external actions."),
    task("Score", "Compare quality, latency and cost, retaining the primary answer.")),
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
    use("Fresh session", "Resume the task with only the brief and approved references."), report())
}

export function patternFlow(card) {
  const entry = [primitives, composites, recipes].find(group => Object.hasOwn(group, card.name))
  if (!entry) throw new Error("Unknown pattern.")
  return { name: card.name, ...structuredClone(entry[card.name]) }
}
