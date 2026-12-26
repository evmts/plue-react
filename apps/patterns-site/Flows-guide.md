# Smithers Flows Guide

This guide covers the new controls in this release of Smithers Flows.

## Inbox and Subscription Lifetime

Open **Block settings** for a step and select **Send output to Inbox** to collect its completed outputs in **Inbox**. Select **Sending to Inbox · Stop** to stop collecting outputs for that step.

Subscriptions apply to that step in the current draft inside the current browser tab until the page reloads. Reloading clears active subscriptions and clears **Inbox** history.

When an open playback run pauses for human review, the **Inbox** button displays a live count (`Inbox · N`). Opening **Inbox** moves pending approval forms under **Approvals · Blocked** while the trace marks them as **Waiting in Inbox**. Closing **Inbox** returns pending forms back to the trace. **Inbox** keeps up to the last 50 resolved decisions and subscribed outputs for the current tab, and **Clear history** empties that list immediately.

## Recording Runs and Evaluations

Open **Run history** to inspect up to the last 20 recorded runs stored on the current device. When local storage is unavailable, runs and evals stay in memory for the current tab.

Start a run with **Play**, and choose **Keep results** to retain workflow and step outputs for review and comparison. Use **Compare with** to view two runs side by side, or choose a step name to open **Step history** and inspect mode, duration, pass count, and edit status. **Clear history** deletes all stored runs and evals for the workflow and its variants on the current device after confirmation.

Select **Save as eval** on a completed workflow run or a completed step run that holds fresh kept output. Leave **Expected text** blank to match the original outcome and output, or enter a phrase up to 500 characters to check that the selected output contains that text. Expected text phrases stay saved on the current device and require **Keep results** on compared runs.

Open **Evals** to check saved evaluations across recorded runs and variants with matching trigger inputs while keeping the workflow idle. Each run row shows its verdict or reused source, run mode, **Original** baseline tag, **Step edited** tag when applicable, and comparison details such as **Different trigger input**, **Result not kept**, **Step missing**, or **Step unfinished**. Select any run button to open that run directly, or select **Remove eval** to delete an evaluation.

## Code Mode and Editing Generated Plans

Open the **More** menu to download `flow.ts` or select **Switch to code mode** to inspect `flow.ts` with syntax highlighting, clickable line markers, line wrapping, **Copy**, and **Download**. The status header labels installed programs as **Implementation** and generated plans as **Generated plan · Bind actions before running**.

On generated plans without local subflows, select **Edit** to update specific instruction or request strings for generated plans. Code view displays static text and keeps code unexecuted. Select **Apply** to commit updated instruction or request strings back to the canvas. Download `flow.ts` to keep broader TypeScript changes, or select **Cancel** to discard edits and reload from the canvas. Unsaved edits prompt for confirmation before leaving the page.

## Setup with Host-Provided Actions, Agents, and Offline Mode

**Sample test** and **Dry run** work offline right away in the browser. Opening **Setup** offline still shows TypeScript package, service, and trigger requirements for the workflow.

Connecting a host enables **Live** runs using host-provided actions, agents, and GitHub App connections.

- **Account confirmation** — Check **Use account** to confirm the connected host account, and select **Refresh** to reload host availability.
- **Host-provided tool actions** — Tool steps let you pick an available provider or keep the host-provided action when the host supplies it. In **Block settings**, tool steps also offer a **Connector action** picker grouped under **Read** and **Write** with example inputs, a custom **Tool name** field, and an **Incoming events** reference list for host triggers. Installed programs that include a host runtime run their installed actions automatically, letting you pick the run location in **Play**.
- **Agents** — Assign a workflow default agent (marked **Local** or **Cloud**), pick a model, and pick an effort level when supported. Override the default on individual agent steps as needed. Disconnected or unavailable providers appear disabled in selectors, and assigned agent, model, and effort badges appear directly on canvas blocks.
- **GitHub App** — Choose an **Installation** and **Repository** when required, and inspect webhook status. Manual runs require repository access, while GitHub event triggers require an active webhook subscribed to the matching event.
- **Host connection flows and scope** — Host-provided **Connect GitHub** and **Connect agent** buttons start connection flows directly on the host. Setup choices stay in the current draft inside the current tab. Moving a block keeps its choice, while copies, imports, history restores, and different accounts start fresh.

## Local Subflows

Extract a contiguous sequence of steps with **Convert to subflow**. Name the subflow, choose the ending step, and review the detected inputs and output before confirming.

Select a subflow block to view its mapped inputs and output, then choose **Open subflow** to edit instructions inside its steps. Saving creates a new immutable local version for that single call, keeping original steps intact on all other calls.

Use **Reuse subflow** to insert an existing local subflow from the current device and map each parameter to a trigger input or an earlier step output. Local subflows live in browser storage on the current device under opaque version IDs. Opening a workflow on a device where that local version is absent displays **Subflow unavailable on this device.**

## Trigger Testing and Activation

Start manual workflows with **Play**. Automatic triggers open **Test trigger**, pre-filled with an example JSON payload.

Edit **Test event (JSON)** and select **Test trigger** to check locally whether the payload matches the trigger settings. Local testing checks the event inside the browser alone, keeping the workflow idle and leaving hosts untouched.

When a host is connected, **Setup** passes preflight (including a GitHub repository and active webhook for GitHub triggers), and a local test matches the current draft, select **Enable trigger** to publish the trigger and active provider selections to the host. Draft edits made afterward remain local while the published trigger runs on the host. Select **Disable trigger** while connected to the same host and account to turn the trigger off. The activation receipt stays in this tab. After a reload, manage the running trigger on its host. When a host leaves an enable or disable request unconfirmed, verify the trigger status on the host before retrying (retrying an unconfirmed activation applies to the original workflow and target).

When working offline, open the **Export** icon, choose **More export options** and switch to the **Trigger** tab to copy or download the trigger entry and add it under `contributes.triggers` on your Smithers host. Exported triggers stay inactive until registered on a host.

## Agent Hand-Off and Exporting

To hand a workflow off to an agent, open the **Export** icon, choose your coding agent, and select **Copy prompt**. Paste the copied prompt into your agent at the **project root** to install a skill that calls the workflow. Review the **Preview prompt and setup** section beforehand, and review proposed changes before letting the agent enable a trigger.

**More export options** opens tabs for direct file hand-offs.

- **SKILL.md** — Copy, download `SKILL.md`, or **Download ZIP** for your agent skills folder.
- **Install** — Pick an install target, **Copy command**, **Download ZIP**, or select **Install to workspace** when available.
- **Smithers TS** — Copy or download `flow.ts` (containing action implementations and `run` for installed programs, or a plan ready for your action implementations).
- **Trigger** — Copy or download the `contributes.triggers` entry for host registration.

Use **Skill settings** to set a custom skill name, activation description, allowed tools, capabilities, preferred model, or automatic model invocation toggle. Use **Import SKILL.md** under **New flow → Patterns → My flows** to paste a Markdown skill into the canvas and review the converted steps before installing.

## Create a Workflow

Choose **New flow → Describe a workflow** or [open the creator directly](https://flows.smithers.sh/?create). The creator follows the editor’s light or dark theme.

### Describe

Type what you want and select **Next**. Try “Every Friday at 9am UTC, review open issues, then ask for approval, then write a team digest.”

To work with an agent, select **Connect agent** and paste the prompt into your agent’s chat. Describe the workflow there. The agent can call `guide_workflow` with your request and any relevant project or skill references.

### Search

The wizard scores the description against saved flows, catalog patterns, and project references. Up to three matches appear as reference cards. Select a card to expand its detail view.

### Choose

When there’s a match, choose how to use it.

- **Reuse unchanged** — Use the closest match as-is.
- **Extend a match** — Clone and modify an existing workflow, preserving the original.
- **Build from scratch** — Create new steps from the description.

A saved draft from another workflow is never selected automatically. When you choose one yourself, its copy becomes visible in the connected session. With an agent connected and **Auto-next** on, the recommended option is chosen after five seconds. Without an agent, the creator waits for your choice. Select any option to choose manually. The timer pauses when the tab is hidden, a dialog is open, or you are inspecting a reference. Auto-next selects only the recommended default and never authorizes external side effects.

### Build

Select a step on the canvas to edit its name and instructions. Press **Escape** to cancel or select **Save changes** to return to the step and rerun the checks. On a short screen, scroll past the walkthrough to see all the steps.

- **Tests** — `readDraft` round-trip, `executableProblem`, and `exportSkill` validation.
- **Dry run** — The creator rehearses one path without invoking models or external tools. If an approval or a tool needs input, the dry run stops there. Later steps remain untested.
- **Plan review** — The creator compares the trigger and step names with the proposal after each edit. A discrepancy is a prompt to inspect the change.
- **Agent review** — A review is optional. Connect an agent to request one. An agent submits `review_draft` with the exact `runId` and `revision`. Stale revisions are rejected.

### Review

If validation or the dry run fails, correct the draft before exporting. **Retry checks** repeats a failed dry run. You can export a draft that stopped for manual input. Select **Export draft** to preview the files or **Back** to revisit earlier stages.

### Controls

| Control | Behavior |
|---|---|
| **Auto-next** toggle | With an agent connected, starts or stops automatic progress |
| **Close** (top-right) | Returns to the standard editor; draft stays on canvas |
| **Undo** | Reverts the last canvas change via the studio undo stack |
| **Back** | Returns to the previous stage |

### Agent Integration

A connected agent uses `guide_workflow` to start the wizard, `get_studio_state` to track `ui.creator` progress, `present_decision` to offer design choices, and `review_draft` to review each built revision. The agent can also edit the draft with standard block tools (`update_block`, `add_block`, `rename_workflow`). Editing from either side bumps the revision. Outside the wizard, `present_decision` shows a floating decision card on the canvas.

### Keyboard and Responsive

All controls are keyboard-accessible. Animations respect `prefers-reduced-motion`. The layout adjusts at 960px (narrow sidebar) and 740px (vertical stack for mobile).

## Engineering patterns

Open **New flow → Patterns**, choose a title, then **Play**. Replace the sample JSON with your evidence. This browser runs the installed program locally. A completion receipt means the analysis finished. Read the verdict inside it before acting. Edited outlines no longer match the installed program. The TypeScript tab exports a standalone Smithers program for each original outline.

| Pattern | Input and result |
|---|---|
| Sidecar shadow | Compare trim, lower or tags on the same text. For model or workflow comparisons supply each lane as `{"name":"model A","operation":"recorded","input":"hello","output":"Hello","tokens":8,"milliseconds":120}`. The input must match the shared input. Scores use exact equality to expected. A shadow fault leaves the primary result intact. This replay spends no model credits. |
| Launch readiness | Supply one revision and CI, install and replay results. Missing, stale, failed, skipped and pending evidence holds the release. Public launches require 999 faster projects in a fixed set of 1,000. Cloud and paid launches also need isolation and provisioning. Paid launches require billing. Add product-specific gates with required. No publish action runs. |
| Work overlap | Supply current and planned or active work with stable IDs. Use the same family for a coordinator and children. Exact goals or issue IDs indicate duplication. Shared contracts cross repositories. Copy notice keys to seen to suppress repeats. This returns warnings to the caller and sends no messages. |
| Classify active projects | Use one record per stable repository ID. Supply humanDays and supported separately, plus previous for change detection. Fork status never overrides activity. Missing information is visible. No remote settings change. |
| VibeLang dialect lab | Preview the built-in effect notation on simple, standalone three-argument Effect.Effect type aliases. Supply before and after token totals for each paired task on the same model and tokenizer, including instructions and retries. Include a holdout split. Verify equivalence independently. The result contains the proposed source, rollback lines and net savings. No files change. |

### Read local GitHub evidence

After building the site, run from `apps/patterns-site` with an authenticated GitHub CLI. The optional adapter only reads GitHub. It runs on the operator's machine before dispatch, outside Play. Provide trusted repository names. Keep private receipts local.

```sh
node run-catalog.mjs active-projects --github <<'JSON'
{"days":90,"repositories":[{"repo":"smithersai/smithers","supported":true}]}
JSON
node run-catalog.mjs work-overlap --github <<'JSON'
{"current":{"id":"editor","repo":"smithersai/smithers","goal":"Update editor","files":["apps/patterns-site/runtime.mjs"]},"work":[]}
JSON
```

For launch-readiness use the same flag with repo, workflow filename, full revision and audience. It reads the exact push runs. Add independently verified install, replay and other records under checks. A successful retry still requires review. The inventory inspects up to 50 recent commits on each of at most 20 repositories and treats GitHub user attribution as a heuristic. Overlap examines the ten most recently updated PRs and the first 100 files of each. Partial coverage is flagged. Include planned work in the work array.

The Lean engineering specification covers gate, isolation, notification, classification and token decision properties. It assumes decoded inputs. It does not verify provider data, compiler semantics or the entire runtime.

## Marketing videos

Open **New flow → Patterns** and select **Marketing**. On small screens, open **Filters**, select **Marketing**, then choose **Show results**. Pick a format and choose **Play**.

| Pattern | Cut | Shots |
|---|---|---|
| Product launch video | 16 seconds, landscape | Opening, feature, payoff, invitation |
| Feature walkthrough video | 25 seconds, landscape | Goal, three steps, result |
| Social video | 10 seconds, portrait | Hook, proof, invitation |

1. Replace the sample name and copy. Use one short line per shot, up to 52 characters and 17 characters per second. Choose **Build cut**.
2. Select a shot and add an approved local screenshot or screen recording. Each clip starts at zero, fits without cropping and holds its last frame if short. Empty shots use animated graphics.
3. Choose **Render video** and keep the tab visible. Review the silent movie, check that the footage supports the claims and remove sensitive material before sharing. Download MP4 or WebM depending on browser support. **Captions** saves WebVTT. **Cut list** saves JSON. Nothing publishes automatically.
4. Use **Run again** to change the brief. Save your files first. Replacing media invalidates the last render. Restarting or closing the run releases media and downloads.

Use a current browser with Canvas capture and MediaRecorder. Local media stays in the tab, including when you send the text brief to Smithers Cloud. A completed run means the timeline is ready. Encoding happens separately in the review panel. If recording is unavailable, download the cut list and captions or open the pattern in Chrome. On upgrade, reopen a fresh pattern to use the latest installed program. Custom edits to the graph use the general flow runner.

After building the editor with Node, try the portable timeline from the patterns-site directory.

```sh
echo '{"product":"Radio","captions":["Find a station.","Pick a mood.","Listen now."]}' | node run-catalog.mjs social-video
```

The exported TypeScript and the CLI return the same ten-second cut list and WebVTT as Play. Only the interactive browser renderer reads local assets and encodes video. Lean models shot boundaries, durations and caption budgets. It does not prove browser encoding or media quality.

### Try the ten research workflows

Choose **New flow → Patterns** and search for `research workflows`. Press **↓** in the search box to focus the first result. From there, **Enter** opens the flow and **↑** returns to search.
**Ready to run** shows the full set of installed programs. Open a pattern
and choose **Play** to inspect its example data. Replace the JSON with your
own records and save the run to keep a copy of the result. The
[workflow reference](../mvp/docs/features/patterns-studio.md#research-workflows)
lists each command, what the flow checks and where human review is needed.
