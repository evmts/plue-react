# Build a Smithers skill in Patterns

Open [Patterns](https://patterns.smithers.sh), choose **New flow** or a template,
and name the flow. Choose a trigger, then drag steps onto a connector or a block.
Dropping on a block inserts after it. The **+** buttons also work by keyboard
or touch. Select a block to edit its instructions, move it with its contents,
duplicate it or remove it. Search **Patterns** for any of the 156 examples.
**Open flow** replaces the whole draft, including the trigger. **Insert steps**
keeps your trigger and inserts the example after the selection. To choose an
exact location, including inside a path, use **+ → Insert pattern**. Each copy
is independent. Rename paths, add up to six and remove empty extra paths in
block settings. Undo reverses each insertion as a unit.

Drag the arrow on a block onto a later block to add its output to the
prompt. In block settings, click an **Insert output** chip at the text cursor
or drag it into the prompt. A dotted line marks each connection to the selected
block. Renaming keeps the connection. Only completed earlier steps on the
same path are available. After a group, use the group's combined result.
Move or delete a source and the editor flags broken connections before export.
The skill instructs the agent to substitute each named output once.

The browser keeps one local draft. **Templates → Save draft** and **Open draft**
transfer editable JSON. Undo restores a replaced draft during the current
session. Drafts and prompts stay on the device. Keep credentials out of them.

## Run the skill

**Preview** shows exactly what **Export skill** downloads. Put the downloaded
`SKILL.md` inside a folder matching its frontmatter name in your agent's skills
directory. For Smithers, use a registered skill library, for example
`skills/pull-request-review/SKILL.md` with
`Registry.layerProject({ root, skills: ["skills"] })`. Invoke the skill by name
with the expected input. Supply any tools and permissions in the host. A skill
does not grant itself permissions.

The result is one Smithers Markdown prompt flow. The agent follows the ordered
instructions, including which branch to take, where to seek approval, when to
stop repeating and how to combine independent results. Parallel execution
depends on the agent host. Treat approvals in a prompt as instructions to the
agent. Enforce mandatory permissions and approval gates in the host.

**Preview → Trigger** exports a separate `@smthrs/triggers` manifest row.
Add it to the host plugin's `contributes.triggers` array and register the skill
under the same flow name. The host supplies manual input, verified GitHub
push or pull request events, or scheduled runs in UTC. Downloading a file
does not start a scheduler or subscribe to GitHub.

## Implementation and checks

The [editor](../../../patterns-site/site/studio.mjs) edits a nested outline
of Markdown instructions. The [exporter](../../../patterns-site/site/flow.mjs)
is shared with the command line. It targets the catalog's `@smthrs/core`
Markdown skill format, `@smthrs/registry` discovery and `@smthrs/triggers`
manifest format. The existing static Worker serves native DOM controls and SVG
connectors. The React canvas in `@smthrs/ui` provides presentation components
but leaves interactive layout and insertion to the renderer. No second flow
runtime or model client runs on this site.

From the repository root, use Node and the workspace Playwright Chromium install.

```sh
node apps/patterns-site/export.mjs draft.json > SKILL.md
node apps/patterns-site/export.mjs draft.json --trigger > trigger.json
node --test apps/patterns-site/*.test.mjs
PATTERNS_URL=https://patterns.smithers.sh node --test apps/patterns-site/browser.test.mjs
```
