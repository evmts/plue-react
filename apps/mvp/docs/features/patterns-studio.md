# Build a workflow in Smithers Flows

This guide describes the available editor. For the wider product direction, see the [Flows product journey](../../../../docs/flow-builder/product.md).

## Start with your agent

On a first visit to [Smithers Flows](https://flows.smithers.sh/), choose your agent and copy the prompt into the client you trust. Patterns opens on its first live request. If you prefer to explore alone, choose **Browse patterns** or **Explore the sample**. Neither choice creates a session. Shared links and existing drafts open directly.

Use **Connect agent** on the toolbar to pair from the canvas. Keep the prompt private. Have the agent confirm the open flow. Ask it to suggest a pattern for a recurring job and explain the input, decisions and required services before editing or running. Use **New flow → Patterns** to choose one yourself. The connection alone does not register events or grant GitHub access.

## Create a workflow

[Open the creator](https://flows.smithers.sh/?create), type a description and
select **Next**. You can choose a match or start from scratch. With a connected
agent, turn off **Auto-next** to make each choice yourself.

Select a step to edit it. **Save changes** runs the checks again. **Escape**
discards the edit. Both return keyboard focus to the step. A dry run stops at
an approval or a tool that needs input. You can still export the draft, but the
remaining steps have not run. A failed dry run blocks export until corrected.

## Start on the canvas

Open [Smithers Flows](https://flows.smithers.sh), choose **New flow → Blank flow** or **New flow → Patterns**,
and name the flow. Choose a trigger, then drag steps onto a connector or a block.
Dropping on a block inserts after it, except when dragging **Repeat** from
the library. The **+** buttons also work by keyboard
or touch. Select a block to edit its instructions, move it with its contents,
duplicate it or remove it. Search **New flow → Patterns** for any example.
Filter by category, topic and trigger together. **Approval-gated** finds
patterns that ask for a decision, whatever starts them. **Copy link** shares
the original example. **Open flow** replaces the
whole draft, including the trigger. **Insert steps**
keeps your trigger and inserts the example after the selection. To choose an
exact location, including inside a path, use **+ → Insert pattern**. Each copy
is independent. Rename paths, add up to six and remove empty extra paths in
block settings. Undo reverses each insertion as a unit.

Drag **Repeat** onto a step or choose **Wrap in repeat** in its settings.
Use the **+** inside the blue edge to add work to each pass. The **+** below
the return bar adds work after the loop. Select **Until** to edit the stop
condition. The loop returns the last result, even at the iteration limit.

**Fan out / fan in** sends the same input to each path and waits for all
results. **Gather & synthesize** starts with evidence and counterpoints.
Select **Fan in** or **Synthesize** to edit how to combine the answers.
Each pattern is one block with editable paths and one output.

Add **Eval** after a step, edit the rubric and set a passing score from
0 to 100. The assigned model scores the previous result and supplies evidence.
An equal or higher score passes. A lower score returns FAIL and the flow
continues. Use the verdict in an **If / else** or **Repeat** condition to
control what runs next. A missing score or evidence stops the run.
Dry runs simulate the output. Project eval suites still run in your project.

Drag the arrow on a block onto a later block to add its output to the
prompt. In block settings, click an **Insert output** chip at the text cursor
or drag it into the prompt. A dotted line marks each connection to the selected
block. Renaming keeps the connection. Only completed earlier steps on the
same path are available. After a group, use the group's combined result.
Move or delete a source and the editor flags broken connections before export.
The skill instructs the agent to substitute each named output once.

Select a manual trigger and choose **Add input** for up to eight named
values. Give each a label and a unique lowercase key using letters, digits
and hyphens. Click or drag its chip into a later prompt. **Expected output**
adds a checklist, JSON keys or verdict choices to an instruction. Use
**Skill settings** beside the flow name to set allowed tools, capabilities,
a preferred model or to disable automatic model invocation.

The browser keeps one local draft. **New flow → Patterns → My flows → Save draft** downloads
editable JSON. Use **Open draft** or drop a JSON draft or Markdown file on
the canvas. **Import SKILL.md** also accepts pasted text. Check the resulting
blocks before using a third-party skill. Studio infers steps from its headings
and lists. **Skill settings** preserves a valid imported skill name and
single-line description independently of the display title. Keep the original
file for other metadata and keep companion files separately. Undo restores a
replaced draft during the current session.

**Share** copies a URL containing the whole draft in its fragment. Anyone
with the link can read it. Keep credentials and private material out of
shared flows. Opening a link preserves the local draft until an edit.

## Reuse a component

Choose **Code Review** from **Smithers** in the block library. Connect the
change to review, adjust the reviewers and passing score, and choose when to
ask for human approval. Add a check to the checks slot. Connect the findings
to a summary or the verdict to a decision. Editing one instance leaves other
reviews unchanged. **Research brief** and **Release check** use the same
mechanism.

Start with **New component**, or select one step and Shift-click another
on the same path. Choose **Make component** or press Command-G (Control-G
on Windows and Linux). Choose **Subflow** for the original subflow editor.
Give inputs and outputs names and types. Expose
settings for values that can vary between uses. Add a slot where a caller can
supply steps. Save a version to **Mine**. Fork a Smithers component to keep
your own definition. Existing instances keep their version.

With a connected agent, use `list_components`, `insert_component`,
`configure_component` and `connect_component`. Use `create_component` to
save a definition or selection and `fork_component` to copy an instance into
your library. Run and export expand the component into its underlying steps.

## Choose what runs

Use **Map** to apply a body to each item with a concurrency limit. **Race**
keeps the first success. **Quorum** waits for the number of successes you
choose. Put retries around the steps that can safely repeat. For a slow call
use **Timeout** with a fallback path. Use **Try / catch** to handle failure.
**Debate** gives opposing views to a referee. **Optimizer** alternates a
proposal with a score and keeps the best result.

Use **Memory** to save or read a named value in a namespace. In the
browser, keep it for this tab, 7 days, 30 days or until you clear it.
Dry runs do not save values. A host without a store keeps values only
for the current run.

An **Eval suite** combines checks on a result. Choose a rubric, unit test
results, schema, exact match, registered scorer, token budget, latency or
regression threshold. Pick required checks or a weighted score. A missing
measurement is unavailable. A check on test results needs the test output
from a previous step.

Use the zoom menu for an overview at 25% or 50%. At 150% or 200% you
can edit settings directly on the block. Choose the score or verdict
output of an evaluation to see compatible conditions. A score can set
a numeric threshold. A verdict can branch on pass or fail or end a loop.

## Dreaming

Open **New flow → Patterns → Dreaming** to review what an agent should remember between sessions. The draft defaults to 02:00 UTC daily. Opening it leaves scheduling off.

For example, if you asked for mobile screenshots in three reviews, the agent could propose adding that preference once, citing the three sessions. A night with no supported change skips approval and writing. Declining stops the run.

Use **Dry run** with fictional excerpts first. For live use, bind **Read project memory** to a scoped, redacted snapshot and **Apply memory patch** to a host that checks the project, revision and approved patch and applies it once. The host must reject a stale revision and require a fresh review. Connecting an agent alone grants no access to its conversations.

## Guide, take over and save a variant

The connected agent can point to a block without moving your selection. The label shows which step it means. **Take over** pauses agent control while you edit. **Resume agent** hands it back. Disconnect to revoke access. If both sides edited during a disconnect, choose which draft to use and recover the other with Undo.

Choose **Point** near the zoom controls to mark a block, an output or an insertion
point. Add a note and choose **Ask**. A connected agent can read the request
in `ui.agent.request`. Selecting a target alone sends no request. Use **Follow**
to move the view with the agent or **Jump to agent** to see one target. You
can keep working while the agent explains a step.

Ask the agent to preview a group of edits with `propose_changes`. Select a
change to locate it. **Revise** returns a note, **Reject** keeps your draft,
and **Accept** applies the group in one undoable edit. If you edit the draft
first, ask for a fresh proposal. Accepting an edit never runs the workflow.
For example, point at a comment step and ask “Add Code Review before this
step. Require 90/100 and send the findings to the comment.” The agent can
propose inserting the component, changing its passing score and connecting
the output in a single group. The proposal applies to that instance. Saving
a new definition or forking one into **Mine** is a separate operation.
Direct editing commands still apply immediately.

An edit to a built-in makes a personal copy in this browser. Open **New flow → Patterns → My flows** to name it. **Save current** updates your version. **Fork new variant** starts another from your draft changes and keeps the previous save. Reopen saved variants from the list grouped by origin. Download a draft for a portable copy. Local variants do not automatically sync across devices.

The agent can inspect the active family through `ui.variants` and use `save_current`, `save_variant` and `open_variant` through `ui_control`. It can use `point_at` for guidance and read the current guide filters and up to 20 matches. The live session shares the current workflow and waiting prompts. Use sample data where needed. A tool prompt can take a supplied result and branch prompts require an explicit choice. When `requiresHuman` is true the person must respond in the run panel. A supplied tool result alone does not prove an external service ran.

## Inspect the workflow code

Choose **Code** to see the same `flow.ts` that TypeScript export downloads.
**Implementation** means the file includes the installed actions. A **Generated plan**
defines the steps and still needs bindings. Mark a line by clicking its number, wrap long lines,
copy the source or download the file. **Canvas** or Escape restores your selection and zoom.
Edit on the canvas to refresh the read-only source. An agent can use `ui_control` with
`show_code` or `show_canvas` and check `ui.view` and `ui.source` before pointing to a block.

## Build with code

Choose **Connect agent** (the plug icon on small screens), select your coding agent,
then choose **Copy prompt** and paste it into the agent’s chat. **View prompt**
reveals the full instructions and private token. Only share it with an agent
you trust to edit and run this flow. The button stays highlighted until the
agent uses the session. **New token** invalidates the previous prompt.

Both the headless endpoint and a live
session offer `author_flow`. It runs JavaScript in a fresh QuickJS realm with
no host tools. Return a draft built with `flow(name, steps, trigger?)` and
`block(kind, name, fields?)`. Use `list_block_types` to inspect fields.

```js
return flow("Review a change", [
  ...["Tests", "Docs"].map(name => block("agent", name, { text: "Review " + name })),
  block("approve", "Review findings"),
  block("output", "Summary")
])
```

The result includes the draft and TypeScript. Review it before setting
`applyToStudio` to true on a connected session. This changes the canvas in
one undoable edit. **Play** runs the flow separately. Implement your actions
before using the exported TypeScript in a project.

To move a local draft, open **Recover a Patterns draft** in the original
browser, download the JSON, then choose **New flow → Patterns → My flows → Open draft**. Session
credentials stay in the original tab.

## Generate an editable draft

Choose **New flow → Generate with local AI** and describe the flow. Try “Every Friday at 09:00 UTC,
review open issues and summarize commits in parallel, then ask for approval,
then write a digest.” Separate steps with *then* or new lines. The quick
version understands common English instructions, including *if … otherwise*,
*until … up to 3 times*, and exact pattern names. It works without a model
download. Try “Every Monday at 10:00 UTC, use the Check suite pattern.”

For a less structured request, **Use local AI** proposes a sequence of steps
using the same model as Play. Check every step, especially conditions,
tool calls and approval gates. **Use this flow** opens the proposal on the
canvas. Closing the dialog preserves the current flow. Generation never runs
the proposed workflow.

## Run a workflow in the editor

Choose **Play**, supply the trigger input and select **Start run**. With
named inputs, fill in each value. Additional freeform input is optional.
The canvas marks the active steps. Expand a row to see the result.
**Choose paths and loop decisions myself** overrides the model
for routing. Approval requires a person's decision. Declining stops the run.
An embedding host can pass `{ layer, tools }` to `openRun` as its fourth argument
or to `play` as `host`. The Effect layer supplies scoped services to the run.
The tools map binds exact role names to functions taking `{ input, instructions }`
and returning an Effect of a nonempty string. For example, an application can
bind `fs.read` to a reader with a virtual filesystem containing only the selected files.
Check authorization and validate paths inside the binding. Never expose unrestricted host
access to imported drafts. Sample and dry runs ignore the bindings. The standalone editor
provides no disk binding. For an unbound tool block, run the authorized tool separately and paste its result.
[Installed examples](flows-live-host.md) offer browser and Smithers Cloud execution.

The original pull request starter opens in **Sample test**. Compare the
subtotal regression with the harmless rename. Both use fixed inputs and
show the expected and actual result before routing the review. This check
never executes pasted code, calls a model or posts to GitHub. To review
your own input, choose a model and verify its decisions. For the CI failure
doctor, paste a failed run manually. Opening a draft registers no events.

General drafts open in **Dry run (instant)**. It previews each resolved prompt without downloading a
model. Choose paths yourself. Enable **Pause on model steps** to edit the
simulated output passed to later steps.

**API / Ollama** sends prompts to your OpenAI-compatible endpoint. Supply
the base URL and model, plus a key if required. These settings stay in
session storage for this tab and are excluded from saved drafts and run
downloads. **Connected agent** appears when a host provides model execution.

The optional **On-device AI** uses Qwen 2.5 0.5B Instruct. Allow about
492 MB for the model download plus working memory. The first model step downloads
pinned weights from Hugging Face and integrity-checked wllama from jsDelivr.
Select **Keep model** before the first use to cache weights across visits.
By default they stay in the tab. Short inputs work best with this model's
4,096-token window. Review decisions and generated text for mistakes.

**Stop** cancels the run. Closing the panel clears the trace. **Save run**
downloads the input and recorded decisions and results, which may be sensitive.
The trace stays separate from saved drafts and skills. Parallel paths share
a single local inference context, so their model calls queue. A run expanding
past 512 actions is refused before work starts.

## Debug a run

Switch to **Debug**. Set a breakpoint beside a block, choose **Run**, and
start playback. **Step** advances one step. Use the timeline and iteration
picker to inspect an earlier pass. Reading the trace makes no model call.
A provider that omits token or cost data leaves that measurement unavailable.

Pin a recorded result to test changes downstream. A pin applies to matching
work with the same incoming data. Review the reuse plan before rerunning
from a step. Earlier work that changed runs again. A pin is a testing choice,
separate from Smithers' durable cache.

## Compare variants

Run two variants on the same inputs. In **Compare**, choose a baseline,
candidate and recorded inputs or saved evals. Inspect changed steps and
case regressions. Only matched cases contribute to the comparison. Scores
from different evaluator revisions are not comparable.

Review the candidate before promoting it. Promotion changes the comparison
baseline in this browser. It can be undone and never deploys a workflow.
A connected agent can use `inspect_workflow` to show the comparison and ask
you to review it. The final choice stays with you.

## Inspect an incremental build

Use **Cache** to inspect evidence from a trusted checkout. Capture the
dependency graph and a run of your usual targets. For example, in a small
test repository with Smithers Build installed, run

```sh
pnpm exec smithers-build graph '//...' --format json > /tmp/graph.json
pnpm exec smithers-build test '//...' --format json > /tmp/first.json
pnpm exec smithers-build test '//...' --format json > /tmp/second.json
```

Import the reports and graph together. Change one input, run the same tests
again and compare the new report. Follow the changed target to its consumers.
A saved Smithers CI `report.json` also carries outcomes. Include the graph
from the same revision for dependency edges. A graph alone says nothing about
which targets actually ran.

For a durable workflow, import the run journal in JSON Lines format. A cache
read links to its producer run and event when recorded. Durable replay uses
the run's own recorded work. A cache write, a skipped step and missing evidence
are distinct. A fast run alone never establishes a hit.

A connected agent can present its own report or journal with
`inspect_workflow` and `show_evidence`, then use `point_at_evidence` to
explain one target. Look for **From agent**. Importing a file yourself
does not give the agent access to its contents.

To check the current local cache, run the inspector from the Smithers
checkout with explicit paths to the files from your project. Import the
resulting JSON in **Cache**.

```sh
node apps/patterns-site/cache-inspect.mjs /tmp/second.json \
  --cache /path/to/project/.flows/cache --graph /tmp/graph.json > /tmp/build-cache.json
node apps/patterns-site/cache-inspect.mjs /tmp/run.jsonl \
  --db /path/to/state.sqlite > /tmp/run-cache.json
```

**Local cache** reports what the inspector could verify at inspection time.
A result may have been evicted or replaced since execution. For SQLite,
compare the current entry with the recording identified by the original
run and event. The inspector omits stored result bodies. Review labels and
other project metadata before sharing the file.

## Run project evals

Open the dropdown beside **Play** and select **Project evals** or choose **Project evals** on the **Eval suite**
pattern. This panel reads the native [Smithers eval](../../../../packages/smithers/agent/evals/docs/guides/author-a-suite.md)
JSON. The suite defines its own target. Opening it leaves the canvas alone.
For checks against saved browser runs, use **Play dropdown → Run history → Evals**.

1. In a trusted project root, run `smthrs eval list --format json`. Paste
   the JSON and choose **Read JSON**. Listing finds modules under `evals/`
   without importing them. Review the selected module and its dependencies.
2. Choose the suite, copy the command, then run it locally yourself or ask
   your authorized project agent to run it. For example,
   `smthrs eval run hello --output run.json`. Use a fresh output filename.
   Execution imports code with your privileges and may incur model costs.
3. Choose **Open file** and select the saved JSON. Inspect each case, scorer,
   score and any error or inconclusive reason. A scored run has no pass verdict yet.
4. If you have a committed baseline, copy the comparison command or run
   `smthrs eval compare ./run.json --output comparison.json`. Open the
   comparison file even if the command exited nonzero. Smithers reports
   pass (0), failure including regression or nondeterminism (1), or an
   inconclusive result (5). If the command failed before writing a file,
   check the CLI error. Flows never creates a baseline.

Files opened in the panel stay in the tab until you close it. The editor
cannot authenticate supplied results. With MCP, call `project_eval` with
`{}` for discovery instructions. Send only approved data. For a command,
supply `{"artifact":{"suites":[{"name":"hello"}]},"suite":"hello"}`.
Verify the listing in your project before execution. To inspect results,
pass the saved run or comparison object as `artifact`. Add `"showInStudio": true`
to display it in a connected tab. Close the panel before another agent
action. MCP sends the supplied JSON through the service. Omit private
paths and metadata and use the local viewer for sensitive or large reports.

## Add a flow to your project

Choose **Export → Add to project → Copy prompt**. Paste the prompt into
the coding agent working in your project. This prompt describes the workflow
and its dependencies. The separate **Connect agent** prompt grants access to a
live editor session. Keep that private.

The installation prompt asks the agent to find existing workflows and tools,
show conflicts before replacing edits and simulate the result. It asks for a
small skill that invokes the workflow through code mode or the project's CLI.
For the pull request example, check for `.claude/skills/pull-request-review/SKILL.md`
in Claude Code or `.agents/skills/pull-request-review/SKILL.md` in Codex.
Verify that the agent discovers the skill and resolves the workflow. If the
same flow is already present, a second installation should leave it unchanged.
Copying the prompt alone changes no files and activates no triggers.

Review **Project setup** in the Markdown before installing. Declare capabilities
such as `fs.read` in skill settings and give tool steps explicit roles. The agent
should verify imports, install missing dependencies, supply host services through
Effect layers and check each action for additional requirements. Request missing
permissions separately. A sentence mentioning a filename cannot declare a dependency.

Use `--manifest` or MCP `export_skill` with `format` set to `manifest` to inspect
packages, recognized services, trigger prerequisites, agent and tool references
with their step numbers. The package list covers direct TypeScript imports.
Confirm any additional dependencies of custom actions in the target project.
Use MCP format `typescript` for the exact source displayed in Code.

The [command-line exporter](../../../patterns-site/export.mjs) accepts
`--prompt`. Over [MCP](../../../patterns-site/mcp.mjs), request `export_skill`
with `format` set to `prompt`. Supply a draft in `flow` or omit it in a live
session to use the open canvas. The default MCP result contains the skill
and trigger description. The CLI defaults to Markdown.

After installation, check the resolved name with `smthrs flow plan <name>`.
When ready to run, use `smthrs flow start <name>` with the approved inputs.
Use `smthrs runs logs <run-id> --follow` for that same run. For an authorized
remote host, use the same `--remote` destination throughout. Check your
[installed CLI](../../../../packages/smithers/README.md) before using
`--ui`. A terminal display option alone does not open the Flows canvas.

## Run the exported TypeScript

**Play dropdown → Preview → Smithers TS** exports a plan. For a general draft, bind the
exported actions with `.toLayer` and supply the resulting layer to the
Smithers interpreter. Register an event or schedule on your host separately.
An installed example includes its implementation. See the
[installed example guide](flows-live-host.md) for its entry point.

The exporter uses the [Smithers flow and plan libraries](../../../../docs/libraries.md).
Captured callbacks defer result formatting, reference substitution and
parallel joins until the engine has the data. A branch must return one of
its declared option indices. An approval must return an explicit boolean.
Declining fails that path before its next action. Connect the approval
action to a real reviewer before enabling writes.

## Run the skill

For the standalone instructions, choose **Play dropdown → Preview → SKILL.md → Download SKILL.md**. Put the downloaded
`SKILL.md` inside a folder matching its frontmatter name in your agent's skills
directory. For Smithers, use a registered skill library, for example
`skills/pull-request-review/SKILL.md` with
`Registry.layerProject({ root, skills: ["skills"] })`. Invoke the skill by name
with the expected input. Supply any tools and permissions in the host. A skill
does not grant itself permissions.

Use **Install** to copy a command for Claude Code, Codex, Antigravity or
Smithers. This command can replace an existing file. Check the destination
before running it in the project directory.
A connected host can also offer **Install to workspace**. **Smithers TS**
provides a typed `flow.ts` for implementing actions. **Download ZIP** packages
the Markdown, TypeScript and any non-manual trigger together.

The Markdown file is one Smithers prompt flow. The agent follows the ordered
instructions, including which branch to take, where to seek approval, when to
stop repeating and how to combine independent results. Parallel execution
depends on the agent host. Treat approvals in a prompt as instructions to the
agent. Enforce mandatory permissions and approval gates in the host.

**Play dropdown → Preview → Trigger** exports a separate `@smthrs/triggers` manifest row.
Add it to the host plugin's `contributes.triggers` array and register the skill
under the same flow name. The host supplies manual input, verified GitHub
push or pull request events, or scheduled runs in UTC. Downloading a file
does not start a scheduler or subscribe to GitHub.

## Implementation and checks

The [editor](../../../patterns-site/site/studio.mjs) edits a nested outline
of Markdown instructions. The [exporter](../../../patterns-site/site/flow.mjs)
and [installation prompt](../../../patterns-site/site/install-prompt.mjs) are shared with the command line. The exporter targets the catalog's `@smthrs/core`
Markdown skill format, `@smthrs/registry` discovery and `@smthrs/triggers`
manifest format. The existing static Worker serves native DOM controls and SVG
connectors. The React canvas in `@smthrs/ui` provides presentation components
but leaves interactive layout and insertion to the renderer. The browser loads
the [Smithers plan](../../../patterns-site/runtime.mjs) on demand. Each run
gets an isolated in-memory engine, with recorded actions and explicit decisions.
The editor and export work independently of the model and engine bundle.

From the repository root, use Node and the workspace Playwright Chromium install.

```sh
node apps/patterns-site/build.mjs  # bundle before serving site/ locally
echo 'Every Friday at 09:00 UTC, use the Check suite pattern' | node apps/patterns-site/export.mjs - --describe --draft > draft.json
node apps/patterns-site/export.mjs draft.json --prompt
node apps/patterns-site/export.mjs draft.json > SKILL.md
node apps/patterns-site/export.mjs draft.json --trigger > trigger.json
node --test apps/patterns-site/*.test.mjs
PATTERNS_URL=https://flows.smithers.sh node --test apps/patterns-site/browser.test.mjs
SMITHERS_LIVE_MODEL_TESTS=1 node --test --test-name-pattern='real on-device' apps/patterns-site/browser.test.mjs
```

## Research workflows

Choose **New flow → Patterns** and search for `research workflows` to see all ten. Open one and choose
**Play** and run the example locally before replacing the JSON with your
records. Use the same input with the command line after running
`node build.mjs` in `apps/patterns-site`, for example
`node run-catalog.mjs canary-health < metrics.json`. Save the receipt to
inspect the result or download the TypeScript for the original pattern.
Editing the steps makes a custom draft and disconnects the installed program.

These ten families had checked examples of repeat use across multiple
organizations in the December research. Each program uses the records you
provide. It cannot establish whether a record is authentic or complete.
No program changes a live ticket, account, payment, test suite or rollout.

| Pattern | Command ID | What to check |
| --- | --- | --- |
| Meeting commitment tracker | `meeting-commitments` | Open commitments without an owner or due date and overdue items at the review date. |
| Support request assignment | `support-assignment` | Assignment by priority, skill and remaining capacity. Escalations keep their reason. |
| Supplier invoice matching | `invoice-match` | Order, receipts, prior billing and invoice amounts in integer minor units. A match still needs payment approval. |
| Sales prospect routing | `prospect-routing` | Existing owner first, then one territory. Resolve missing or ambiguous links yourself. |
| Sales forecast risk review | `forecast-risk` | Open and at-risk amounts at the snapshot date. Resolve excluded records before relying on the totals. |
| Flaky test quarantine | `flake-quarantine` | A time-limited proposal needs mixed results in the same environment at one revision, plus an owner. |
| Canary health gate | `canary-health` | Each slice needs current control and canary readings with enough requests. Review absolute and relative limits. |
| Visual regression check | `visual-regressions` | Compare small matching RGBA crops in row order, eight hex digits per pixel. Review differences before changing baselines. |
| Flaky test repair validation | `flake-repair` | Check the required number of independent passing sessions on the candidate. Future failures remain possible. |
| Localized app screenshots | `localized-screenshots` | Generate SVG layouts from localized copy and screen rows. Review every locale before converting to PNG. |

After building, run `node verify-research.mjs` with Z3 installed. This
checks each exported decision function over the Cartesian product of the
input values listed in the script. It checks decisions and selected counts
within those bounds. It does not verify external services, translation
quality, rendering across devices or correctness for arbitrary inputs.
