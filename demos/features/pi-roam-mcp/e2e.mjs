#!/usr/bin/env node
// Pi Roam MCP bridge: cross-session shared-memory handoff through Smithers.
// Run: node --test demos/features/pi-roam-mcp/e2e.mjs
// Config: node demos/features/pi-roam-mcp/e2e.mjs --config /absolute/store.db
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { McpClient, StdioTransport } from "@earendil-works/pi-mcp";

const repoRoot = resolve(import.meta.dirname, "../../..");
const sourceBin = resolve(repoRoot, "packages/smithers/src/bin.ts");
const useNative = !!process.env.SMTHRS_BIN;
if (useNative && !isAbsolute(process.env.SMTHRS_BIN)) {
  process.stderr.write("SMTHRS_BIN must be an absolute path\n");
  process.exit(1);
}
const serverCommand = useNative ? process.env.SMTHRS_BIN : process.execPath;
const serverArgs = useNative ? ["--mcp"] : ["--no-warnings", sourceBin, "--mcp"];

function serverEntry(storePath) {
  return {
    command: serverCommand,
    args: serverArgs,
    env: { SMITHERS_MEMORY_DB: storePath, SMITHERS_DISABLE_SYSTEM_KEYRING: "1" },
    description: "Smithers durable flows, TODOs, and shared agent memory",
    timeout: 240,
  };
}

if (process.argv.length > 2) {
  if (process.argv[2] !== "--config" || process.argv.length !== 4) {
    process.stderr.write("Usage: node e2e.mjs --config /absolute/path/to/memory.db\n");
    process.exit(1);
  }
  const storePath = process.argv[3];
  if (!isAbsolute(storePath)) {
    process.stderr.write("Store path must be absolute\n");
    process.exit(1);
  }
  if ([storePath, serverCommand, ...serverArgs].some((part) => part.includes("${"))) {
    process.stderr.write("Variable interpolation is not expanded by Pi Roam\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ mcpServers: { smithers: serverEntry(storePath) } }, null, 2) + "\n");
  process.exit(0);
}

async function withSession(root, name, fn) {
  const home = join(root, name);
  mkdirSync(join(home, "work"), { recursive: true });
  const entry = serverEntry(join(root, "shared-memory.db"));
  const transport = new StdioTransport({
    command: entry.command,
    args: entry.args,
    env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, ...entry.env, NODE_NO_WARNINGS: "1" },
    inheritEnv: false,
    cwd: join(home, "work"),
  });
  const client = new McpClient({
    name: `pi-roam-demo-${name}`,
    version: "1.0.0",
    connectTimeoutMs: 300_000,
    requestTimeoutMs: 180_000,
  });
  try {
    await client.connect(transport);
    await fn(client);
  } finally {
    await client.close();
  }
}

function configChild(...args) {
  const env = { PATH: process.env.PATH, SMTHRS_BIN: process.env.SMTHRS_BIN };
  return spawnSync(process.execPath, [import.meta.filename, "--config", ...args], { env, encoding: "utf8", timeout: 10_000 });
}

test("--config emits valid entry for absolute path", () => {
  const store = join(tmpdir(), "test results.db");
  const result = configChild(store);
  assert.equal(result.status, 0);
  const parsed = JSON.parse(result.stdout);
  assert.equal(parsed.mcpServers.smithers.env.SMITHERS_MEMORY_DB, store);
  assert.equal(parsed.mcpServers.smithers.timeout, 240);
  assert.deepStrictEqual(parsed.mcpServers.smithers.command, serverCommand);
  assert.deepStrictEqual(parsed.mcpServers.smithers.args, serverArgs);
});

test("--config rejects relative path", () => {
  assert.equal(configChild("relative.db").status, 1);
});

test("--config rejects variable interpolation", () => {
  assert.equal(configChild(join(tmpdir(), "${USER}", "memory.db")).status, 1);
});

test("--config rejects excess arguments", () => {
  assert.equal(configChild(join(tmpdir(), "a.db"), "extra").status, 1);
});

test("cross-session handoff via shared memory", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-roam-mcp-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const revision = `rev-${Date.now()}`;
  const handoffKey = `handoff-${revision}`;
  const handoffValue = {
    revision,
    status: "failed",
    failure: "lint: 3 errors in src/auth.ts",
    nextAction: "fix lint errors then re-run ci",
  };
  const handoffTags = ["source:pi-roam", "scope:handoff"];

  await withSession(root, "session-a", async (client) => {
    const saved = await client.callTool("call_write_tool", {
      name: "memory_set",
      arguments: { key: handoffKey, value: JSON.stringify(handoffValue), tag: handoffTags },
    });
    assert.notEqual(saved.isError, true, `memory_set failed: ${saved.content?.[0]?.text}`);
  });

  await withSession(root, "session-b", async (client) => {
    const recalled = await client.callTool("call_read_tool", {
      name: "memory_recall",
      arguments: { query: "lint" },
    });
    assert.notEqual(recalled.isError, true, `memory_recall failed: ${recalled.content?.[0]?.text}`);
    const facts = JSON.parse(recalled.content[0].text);
    const match = facts.find((f) => f.key === handoffKey);
    assert.ok(match, `fact ${handoffKey} not found in recall`);
    assert.deepStrictEqual(JSON.parse(match.text), handoffValue);

    const read = await client.callTool("call_read_tool", {
      name: "memory_get",
      arguments: { key: handoffKey },
    });
    assert.notEqual(read.isError, true, `memory_get failed: ${read.content?.[0]?.text}`);
    const getMeta = JSON.parse(read.content[0].text.split("\n\n")[0]);
    assert.deepStrictEqual(getMeta.value, handoffValue);
    assert.deepStrictEqual([...getMeta.tags].sort(), [...handoffTags].sort());

    const approval = await client.callTool("call_write_tool", {
      name: "approvals_approve",
      arguments: {},
    });
    assert.equal(approval.isError, true);
    assert.match(approval.content[0].text, /Unknown tool: approvals_approve/);

    const rootOverride = await client.callTool("call_read_tool", {
      name: "memory_list",
      arguments: { root: join(root, "other") },
    });
    assert.equal(rootOverride.isError, true, "root override must be refused");
    assert.ok(
      rootOverride.content[0].text.includes("--root is not accepted over MCP"),
      `unexpected refusal: ${rootOverride.content[0].text}`,
    );
  });
});
