# Smithers Flows product journey

**Product direction · December 20, 2026.** See [scope and current availability](README.md). The journey below defines what to build. It takes precedence over the earlier standalone builder mock for this product.

## Before anyone arrives

Maintain a broad, categorized [Patterns library](catalog-research.md). Cover both everyday jobs and advanced work that only makes sense for a particular user. Every featured pattern needs an example, expected result, required access and a clear first action. A connected agent can discover the whole collection a category at a time and retrieve the detail it needs.

## First visit

1. **Connect your agent.** Show the benefit first. The agent can help choose a useful flow, explain it on the canvas and run it with the user. Offer a single copy action for the selected agent. Show where to paste the prompt, who gains control of this tab and how to disconnect. Never expose a private token in a shared draft or run.
2. **Open Patterns on connection.** Confirm the agent actually reached this canvas. Copying the prompt is still a waiting state. Keep manual browsing available if the agent is absent. When reconnecting to active work, preserve it and offer to resume instead of replacing it.
3. **Offer one relevant job.** Let the agent use permitted project context, its own memory when available, the current conversation and existing connectors. Give one reason and a concrete result to expect. If context is thin, ask the user to choose a category or identify something they did twice recently. Keep other categories one click away. Do not require a profile, GitHub or CI for every user.
4. **Open the selected pattern on the existing canvas.** Retain the familiar blocks, paths and editing controls. The agent explains the outcome, then points to each step as it describes the input, decision and consequence. Let the user interrupt, inspect a different block, skip the tour or take over.
5. **Try it.** Explain what each connector reads or changes, which access is already available and which steps need the user's environment. Offer a simulation with example data alongside a real run with the required connections. Ask only for access needed for the chosen path. Let someone change a sample and see the other branch. A simulation cannot post, pay, deploy or otherwise change an external service.
6. **Make it repeatable.** Keep the useful flow, inputs and result history available for the next occurrence. Offer a fresh run, a comparison or an evaluation from the selected example. Activating future events is a separate explicit action.

## Adapt a workflow without losing the original

Show one entry for each goal. For example, **Track commitments from meetings** might produce a draft recap or propose tickets after a person confirms the owners. Show the tradeoff and the required connectors before opening a variant. A user should be able to start from any version and return to the same goal in the library.

Opening or touring a built-in leaves it intact. The first edit creates a personal variant. **Save current** updates the editable version. **Fork new variant** names a separate version with the current draft changes and keeps the parent at its last save. A changed name alone does not establish a new workflow goal. The person and agent share the same choices. Saving a version does not start a run, publish it or grant access. Retrying a run is a separate action.

Test both directions. The person selects one block and the agent explains another without moving the inspector. Then the person takes over while the agent is midway through a change. The agent can observe the result but must wait for explicit resumption before making another edit. On reconnect, preserve both sides of a conflict and make the recovery path visible.

## Build up an agent over time

Start with an agent the user trusts. Give that connection a name and show what it can do. The person can add a skill, attach a workflow, grant access to a specific repository or remove a permission independently. Through code mode over MCP, the agent can discover authorized workflows, call them and delegate work to another permitted agent. A skill can suggest when to use an action. Only the connection and host can grant access.

Treat an agent as a connection like any other. Distinguish an agent that can drive the canvas from one that can also receive calls from a workflow. Use the existing adapter for that return path. Connecting a tab alone never exposes a laptop, terminal, private history or subscription credentials.

For local Smithers runs, support the user's existing Codex login and signed-in Claude Code through its dedicated adapter. Prefer an eligible local subscription when the user asks Smithers to choose. Keep the Claude Code subscription local. For a hosted agent, offer a separately authorized compatible model endpoint and named account. Show the destination, permissions and billing source before enabling it. See [how to choose an agent](design.md#choose-an-agent-only-when-needed).

## One shared run

A pull request review illustrates the three independent choices.

| Choice | Example |
| --- | --- |
| Where the workflow runs | Smithers Cloud keeps the run and its history. |
| Which agent reasons about the change | A named connection sends the authorized diff to Claude Code on the maintainer's laptop. Only the agent call goes there. |
| Where a tool acts | A separate sandbox uses the team's GitHub connection to submit the approved review. The agent's login grants no GitHub access. |

The user and agent see the same decisions and results within their permissions. The person can approve in the canvas and the agent can continue in chat. Identify who made each decision. A request for an explanation never authorizes execution.

If the laptop disconnects, follow the workflow's existing recovery rules. A step may wait, fail or use an explicitly permitted alternative. Independent work follows the plan. Surface the actual state and any decision required. The editor never invents a retry, switches to a paid account, substitutes samples or repeats an external write on its own.

## Add a workflow to a project

Keep each operation in one reusable Smithers action. A workflow can compose it with others or expose it alone. Code mode, an MCP tool and an installed skill should all invoke that same workflow with the same permissions and run history.

The [installation prompt](../../apps/mvp/docs/features/patterns-studio.md#add-a-flow-to-your-project) asks the agent to resolve existing dependencies, adapt the integration to local conventions and install a small skill where that agent discovers it. The skill describes when to use it and how to invoke the workflow. Keep branching, approvals and recovery in the workflow. Adding an unchanged flow twice should leave one copy. If a local edit conflicts, show the difference before replacing it.

The monitoring goal is one launch and one run. A request to open the UI should attach to that run, including on a configured remote host. If the host only offers logs, follow the run there. Closing the view must never cancel, restart or duplicate the work.

## Three acceptance journeys

- **A maintainer** connects from a repository after a failed check. The agent recommends failure diagnosis, highlights the missing-evidence branch and explains GitHub access. The maintainer tries sample logs first, then supplies real logs. The person approves a rerun and the agent continues on the same run. No second rerun is triggered.
- **A 3D artist** working with Three.js sees an asset-loading investigation ahead of generic review examples. A sample scene demonstrates the result. The person selects their own scene, inspects the largest asset and saves a loading budget as an evaluation. No repository connection is required for the sample.
- **A new user with no context** chooses meeting follow-up. The agent walks through the example transcript and pauses at ticket creation. A mock run creates no tickets. A real run shows destination and owners for confirmation. Declining stops creation and leaves the proposed actions available.

## Return visit

Open the last useful result with its date and source. Distinguish a running job, an idle saved flow and an active schedule. A person can rerun with fresh input, see which steps were reused, compare a change against a saved case and drill down without the agent present. See [the canvas states](design.md).

---

# Flow Builder & Monitor — Product

> Superseded on 2026-10-20 by `apps/mvp/docs/rulings.md` (FLOW-4; decision 0014). Kept as prior art.

Stage: **vision ruled by Will (2026-09-18); sentence wording still open.**

Will's ruling, verbatim: "I imagine working with smithers to build a workflow to
mostly just be an agent walking you through building and potentially running the
workflow in real time with n8n animation and what you are talking about [the
content-addressed re-run]. So I think we have a vision." Added later the same day:
"one thing we need in workflows is predictions on how long things will take."

So the product is three things on one canvas: **the agent walks you through
building it, it runs live in front of you, and every number is predicted before
you pay for it** — how long a run will take, and what an edit will re-run.

---

## Proposed one sentence — v3 (after the engine survey)

> Smithers makes an agent run incremental: the whole run is a content-addressed
> graph, so you can change one step of a two-hour run and pay for one step,
> watching the rest come back as cache hits.

Earlier drafts, kept for the record:

- **v2** — "Smithers gives every agent run a graph you can act on: watch it draw
  itself as the agent works, grab any node to steer, pin or re-run it, and edit
  the flow without ever leaving typed code in git."
- **v1** — "Smithers turns every agent run into a live graph you can read while
  it runs, steer at any node, and fork from any step — a flow builder where the
  agent holds the pen and the canvas is just a view of typed code in git."

Why v3: the engine survey found a property no competitor has and none can
retrofit. A node's step key is a function of what it consumes, so editing one
node re-keys that node and everything downstream of it **and nothing else** —
"that is the entire invalidation mechanism" (`flows/plan/src/Plan.ts:4-12`).
Node ids never enter the hash, so renaming and moving nodes is free. Cache state
is legible before a run (`PlanNodeStatus = ["cached","run"]`) and after
(`Settlement.outcome ∈ {built, clean, failed, skipped, deferred}`).

n8n's answer to the same problem is manual data pinning plus partial execution,
which the user has to set up by hand and which lies when the pin goes stale.
Ours is a build system. Watching a graph light up is table stakes — three
products already ship it. Paying for one step of a two-hour agent run is not.

See decisions.md D-021.

---

## The three bets underneath it

After Will's ruling: bets 3 (agent as visible peer) and 1 (one surface) are the
experience, bet 4 (incremental re-runs) is the differentiator, bet 2 (code stays
the source of truth) is the constraint, and bet 5 (predictions) is new.

**Bet 1 — Monitor first: the builder and the monitor are one surface at two
times.** Nobody in the survey has merged them. Temporal has only the monitor and
third parties are bolting authoring onto it. n8n has both as separate screens
with a copy-the-data bridge. One graph plus a time cursor — "now" is the builder,
the past is the monitor — is a real product shape nobody occupies.
*Falsifiable claim:* a user watching a Smithers run today cannot answer "what is
it doing and what will it do next" without reading logs.

**Bet 2 — The flow file stays the source of truth.** Every n8n complaint is
downstream of canvas-as-truth: unmergeable diffs, no code review, a complexity
ceiling. We already have typed TypeScript flows in git. A canvas that gives that
up to gain drag-and-drop trades our only structural advantage for the thing that
killed two competitors this year.
*Falsifiable claim:* engineers will not adopt a flow tool whose output they
cannot review in a PR.

**Bet 4 — Incremental re-runs (the new one, and the strongest).** The run is a
content-addressed DAG. Edit a node, and exactly that node and its downstream
re-key; everything upstream and everything unrelated is a cache hit. This is
Bazel's incrementality pointed at agent work, it is already true in the engine,
and it is not a UI feature a competitor can ship on top of a JSON canvas.
*Falsifiable claim:* people abandon long agent runs rather than re-run them, and
will pay to edit one step instead.

**Bet 5 — Every run is predicted before it starts (Will, 2026-09-18).** Each
node shows an expected duration before it runs, the run shows an ETA on its
critical path, and a running node shows progress against its prediction. The
re-key preview is the same feature pointed at an edit. The data exists: attempts
are recorded per step key with start and finish times, and an action tag is
stable across re-keys, so history by tag gives p50/p90. No predictor exists yet.
*Falsifiable claim:* agent steps vary too much for a p50 to be useful; if p90/p50
is routinely above 3, show a range or nothing.

**Bet 3 — The agent edits the graph as a visible peer.** Figma, Zed and Cursor
all shipped agent-as-collaborator on a shared surface in 2026. Nobody has done it
on a flow graph. The mechanic: the agent's proposed nodes appear live with
presence state, you take the pen mid-edit, and the change lands as a reviewable
diff.
*Falsifiable claim:* users want to watch and interrupt, not receive a finished
flow.

## Alternate one-sentence framings (pick or discard)

- *Monitor-led:* "The missing screen for agent work: watch a run as a graph,
  stop it at a node, fork from any step."
- *Builder-led:* "n8n's canvas over real TypeScript — the agent drafts the flow,
  you edit it visually, git sees a clean diff."
- *Co-authoring-led:* "You and the agent build the flow on the same canvas, and
  the canvas is where it runs."

## What is deliberately not claimed
- Not an integrations marketplace. Nodes are our typed actions, not 500 SaaS
  connectors.
- Not an eval platform. We emit traces; others score them.
- Not no-code. Engineer-grade is the segment; the visual layer is for reading and
  steering, not for avoiding code.

## Open, needs Will
1. Which bet is the pitch and which are supporting.
2. Whether the buyer is the engineer running agents or the team watching them.
3. Whether "builder" is even the right word if the agent writes the flows —
   see decisions.md D-011.

---

## User stories — NOT YET WRITTEN
Blocked on the one-sentence ruling. Each story will be a person saying, in their
own words, why they want this, with the workaround they use today and what it
costs them.
