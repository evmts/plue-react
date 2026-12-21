# Smithers Flows Guide

This guide covers the new controls in this release of Smithers Flows.

## Inbox and Subscription Lifetime

Open **Block settings** for a step and select **Subscribe** to collect its completed outputs in **Inbox**. Select **Subscribed · Unsubscribe** to stop collecting outputs for that step.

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

When working offline, open **Export skill**, choose **More export options** and switch to the **Trigger** tab to copy or download the trigger entry and add it under `contributes.triggers` on your Smithers host. Exported triggers stay inactive until registered on a host.

## Agent Hand-Off and Exporting

To hand a workflow off to an agent, open **Export skill**, choose your coding agent, and select **Copy prompt**. Paste the copied prompt into your agent at the **project root** to install a skill that calls the workflow. Review the **Preview prompt and setup** section beforehand, and review proposed changes before letting the agent enable a trigger.

**More export options** opens tabs for direct file hand-offs.

- **SKILL.md** — Copy, download `SKILL.md`, or **Download ZIP** for your agent skills folder.
- **Install** — Pick an install target, **Copy command**, **Download ZIP**, or select **Install to workspace** when available.
- **Smithers TS** — Copy or download `flow.ts` (containing action implementations and `run` for installed programs, or a plan ready for your action implementations).
- **Trigger** — Copy or download the `contributes.triggers` entry for host registration.

Use **Skill settings** to set a custom skill name, activation description, allowed tools, capabilities, preferred model, or automatic model invocation toggle. Use **Import SKILL.md** under **Templates and drafts** to paste a Markdown skill into the canvas and review the converted steps before installing.
