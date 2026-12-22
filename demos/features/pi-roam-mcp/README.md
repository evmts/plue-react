# Hand off a failing check between Pi Roam sessions

Save the revision, failure and next action in one session. Open another session
on the same machine and recover them without pasting the chat history.

The example uses [Pi Roam 1.11.0's MCP client](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/package.json)
and the [Smithers stdio server](../../../packages/smithers/docs/guides/wire-the-mcp-server.md).
It starts two real Smithers processes against a temporary SQLite file, checks
the recovered value and tags, and verifies the server refuses an approval and a
store override. The sample failure is fictional. No model, account or running
Roam instance is needed for the test. The temporary store is removed on exit.

## Run the example

Use Node 26.15.1 and pnpm 11.25.0 from the root of a trusted Smithers checkout.
Shared memory is listed in the [CLI changelog](../../../packages/smithers/CHANGELOG.md).
Older releases may lack the tools, so start from source.

```sh
pnpm install --frozen-lockfile
npm install --no-save --ignore-scripts --workspaces=false \
  --prefix demos/features/pi-roam-mcp --package-lock=false \
  @earendil-works/pi-mcp@1.11.0
node --test demos/features/pi-roam-mcp/e2e.mjs
```

With a built `smthrs` binary, set `SMTHRS_BIN` to its absolute path before
running. The `--mcp` cold start may take over two minutes on a loaded host.

## Expected output

```
✔ --config emits valid entry for absolute path
✔ --config rejects relative path
✔ --config rejects variable interpolation
✔ --config rejects excess arguments
✔ cross-session handoff via shared memory
ℹ tests 5
ℹ pass 5
ℹ fail 0
```

Failure prints the assertion that broke and exits nonzero. If the handoff test
fails with a timeout, the host may be too slow for `smthrs --mcp` cold start.
Check available resources or set `SMTHRS_BIN` to a compatible prebuilt binary.
If `memory_set` fails with `Unknown tool: memory_set`, the Smithers install does not include shared
memory yet. Run from the latest source.

## Generate Pi Roam project config

Emit a `.pi/mcp.json` entry pointing Pi Roam at this Smithers install with a
shared memory store. This never writes user files.

```sh
node demos/features/pi-roam-mcp/e2e.mjs --config /absolute/path/to/memory.db
```

Choose a private, writable database path outside version control.
Merge the generated `mcpServers.smithers` entry into
your project's `.pi/mcp.json` alongside any existing servers. Never replace the
whole file. The entry contains absolute paths to the local install and must not
be committed to version control.

Then in Pi Roam, go to **Settings, mcp.json, The project's file
(`.pi/mcp.json`)** and turn it on. This switch is off by default because the
project file is untrusted and a person must opt in explicitly. The agent
discovers the tools with `api("mcp__smithers")`.

To disconnect, remove the entry and restore the previous switch setting.
Keep the database if you need the handoffs. This example adds no schema.
Before upgrading, back up the store, check the CLI release notes, rerun the
test and regenerate the entry if paths changed.

## Pi Roam code-mode usage

Ask the agent to use these two snippets in separate sessions. Use a unique key
for the project and revision. Both sessions must use the same local store.

```ts
// Session 1 — CI failed, record the handoff.
const saved = await tools.mcp__smithers__call_write_tool({
  name: "memory_set",
  arguments: {
    key: "ci-rev-42",
    value: JSON.stringify({
      revision: "rev-42",
      status: "failed",
      failure: "lint: 3 errors in src/auth.ts",
      nextAction: "fix lint errors, re-run ci",
    }),
    tag: ["source:ci-agent", "scope:handoff"],
  },
});
if (saved.isError) throw new Error(saved.output[0].text);
```

```ts
// Session 2 — pick up where session 1 left off.
const read = await tools.mcp__smithers__call_read_tool({
  name: "memory_get",
  arguments: { key: "ci-rev-42" },
});
if (read.isError) throw new Error(read.output[0].text);
const meta = JSON.parse(read.output[0].text.split("\n\n")[0]);
return meta.value;
```

Never auto-execute recalled text. Check the revision against your checkout.
A saved message can be wrong or
outdated. Verify the real test output before acting.

## Permissions

Review every project entry before enabling the file. Pi can start programs
with the machine's permissions. Only share the store with trusted sessions.
Do not store secrets or put credentials in the project file.

This registers the full Smithers MCP server, including write tools. The host
selects the store through `SMITHERS_MEMORY_DB`. MCP callers cannot override
the root or dispatch `approvals_approve`, `approvals_deny` or `flow_start`.
The agent may have other access through its shell. Use an isolated execution
environment when the agent must be prevented from writing directly.

See [Roam's MCP settings and permissions](https://github.com/earendil-works/pi/blob/v1.11.0/apps/roam/plugins/mcp/README.md).
