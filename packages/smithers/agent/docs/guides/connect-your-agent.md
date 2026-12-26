---
title: "Try the agent in your browser, or connect your own"
description: "Run the demo on agent.smithers.sh, connect an agent on your machine through the local bridge, and look up its flags, failure codes, limits and protocol."
sidebar:
  order: 14
---

`agent.smithers.sh` is a page that runs an agent and shows its text, each call
it makes and each result. It has a demo, and it can drive an agent of yours that
runs on your own machine.

If the address opens this documentation instead, the page isn't switched on yet.
[Run it from a checkout](#run-the-page-yourself).

## Run the demo

Pick an example and press **Run**.

- The agent loop is real: the `@smthrs/agent` loop the
  [Quickstart](../quickstart.md) runs, in a worker in your tab.
- The model is scripted. It plays the answers written for each example, so it
  can't answer a question of your own.
- It needs no key and no account, and the run sends nothing out of the tab. The
  files an example reads are part of the page.

To ask your own question, connect your own agent.

## Connect your agent

You need:

- An agent that speaks the [Agent Client Protocol](https://agentclientprotocol.com)
  (ACP) on stdin and stdout. Its own documentation has the command that starts
  it that way. `my-agent --acp` stands for that command on this page; it isn't a
  real program.
- A checkout of the Smithers repository, Node.js 26.15.1 or later, and pnpm
  11.25.0. The bridge isn't on npm.

1. Get the bridge:

   ```bash
   git clone https://github.com/smithersai/smithers.git
   cd smithers
   pnpm install
   ```

2. Start it with the folder your agent works in. Everything after `--` is your
   agent's command:

   ```bash
   pnpm --filter @smthrs/agent-site bridge --dir /path/to/project -- my-agent --acp
   ```

   Your agent starts in that folder, so give full paths in its command.

   The bridge prints what it shares, then a pairing code and a link:

   ```text
   Pairing code: 7717.k3wq8zr5tnca (one page, 5 minutes)
   ```

3. Open the link, `agent.smithers.sh/#connect=7717.k3wq8zr5tnca` with your own
   code. The page opens its **Connect your agent** dialog with the code filled
   in. Nothing connects yet.

4. Press **Connect**. If your browser asks whether the page may reach apps on
   this device, allow it. Chrome asks.

5. Write a message and press **Run**.

The part of the link after `#` never reaches a server. A code works once. When
it expires, or the page disconnects, the bridge prints a new one.

Your agent starts when the page connects. It keeps its session from one message
to the next, until a run stops or fails or the page disconnects.

### Flags

| Flag                  | What it does                                                                       |
| --------------------- | ---------------------------------------------------------------------------------- |
| `--dir <folder>`      | The folder your agent works in. Required.                                          |
| `--port <number>`     | The port on `127.0.0.1`. 7717 unless set.                                          |
| `--origin <origin>`   | One more page that may connect, such as `http://localhost:5173`. Repeat for more.  |
| `--env <NAME>`        | One more variable of your terminal that your agent gets, by name. Repeat for more. |
| `--name <name>`       | What the page calls your agent. Its command's name unless set.                     |
| `--allow-permissions` | Grant what your agent asks permission for. See [Permissions](#permissions).        |

## What the bridge can reach

The page can send the bridge three things: the pairing code, a message for your
agent, and a stop. It can't choose the command, the folder, a variable or a
permission. Those come only from your command line.

The bridge:

- listens on `127.0.0.1` only, so other machines can't reach it;
- answers only a page from `agent.smithers.sh`, or from an `--origin` you named;
- lets one page in at a time, with a code it made. After five wrong codes in a
  row it stops;
- gives your agent `PATH`, `HOME`, `USER`, `LANG`, `TERM`, `TMPDIR`, `SHELL` and
  `LC_*` from your terminal, and nothing else you didn't name with `--env`;
- replaces the folder's path, your home folder's path and known secrets in what
  it sends the page.

**The bridge isn't a sandbox.** Your agent runs as you, with its own tools,
model and login. It can reach every file you can, inside `--dir` or not, and the
network. Its model provider may charge you for a run. Connect only an agent you
would run in that folder yourself.

## Permissions

Some agents ask before they run a tool. The bridge answers for you:

- **Refuse**, the default. Your agent is told no each time it asks.
- **Approve.** Add `--allow-permissions`:

  ```bash
  pnpm --filter @smthrs/agent-site bridge --dir /path/to/project --allow-permissions -- my-agent --acp
  ```

  Each request is granted once, never for the whole session. A request that
  offers only a session-wide grant is refused.

The page doesn't show the requests, and you can't answer one at a time. An agent
that doesn't ask isn't stopped by either setting. To limit such an agent, use its
own settings.

## Stop it

- **Stop** on the page ends the run.
- **Disconnect**, or closing the tab, stops your agent. The bridge waits for the
  next page with a new code.
- Ctrl-C in the terminal stops your agent and the bridge.

An agent that doesn't leave by itself in two seconds is killed, with the
processes in its group. A process your agent moved to a group of its own can
stay, so check for it when your agent starts servers or background jobs.

## Failure codes

The page shows a sentence, with the code as `data-code` on its alert. The
bridge's terminal logs what happened as codes, with a `reason` when your agent
failed. It never logs messages or answers.

| Code                 | The page says                                                                                      | Cause                                                                                                                                              | Fix                                                                                                                                            |
| -------------------- | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `limit_time`         | The run reached its time limit. Try something smaller.                                             | The run took longer than its [limit](#limits).                                                                                                     | Ask for a smaller piece of the work.                                                                                                           |
| `limit_steps`        | The run reached its step limit. Try something smaller.                                             | The run made more steps than its limit, or your agent said it reached its own.                                                                     | Ask for a smaller piece of the work, or raise your agent's own limit.                                                                          |
| `limit_output`       | The run reached its output limit. Try something smaller.                                           | The run wrote more than its limit, or your agent said it ran out of tokens.                                                                        | Ask for a shorter answer, or for a file in the folder instead of text.                                                                         |
| `limit_input`        | That message is over 32 KB. Shorten it.                                                            | The message is over its limit.                                                                                                                     | Put the long part in a file in the folder and name the file.                                                                                   |
| `unavailable`        | The demo can't run. Reload the page, or try another browser.                                       | The demo's worker or its WebAssembly didn't load.                                                                                                  | Reload the page. If it stays, use a browser from [the tested list](#browsers-and-systems).                                                     |
| `bridge_unreachable` | This page can't reach the bridge. Start it, allow access if your browser asks, then connect again. | No bridge listens on that port, your browser blocked the page from reaching this device, or the bridge doesn't know the page's address.            | Start the bridge. Allow the page in the browser's site settings. If the bridge logs `refused_origin`, name the page's address with `--origin`. |
| `bridge_refused`     | The bridge refused this page. Use the newest code it printed, in one page at a time.               | The code is wrong, used or older than five minutes, or another page is connected.                                                                  | Use the last code the bridge printed. Disconnect the other page first.                                                                         |
| `bridge_lost`        | The connection to your agent closed. Check that the bridge is running, then connect again.         | The bridge stopped, or the connection to it broke.                                                                                                 | Start the bridge again and use its new code.                                                                                                   |
| `agent_failed`       | The agent stopped with an error. For your own agent, see the bridge's terminal.                    | Your agent's command didn't start, it exited, it answered with an error such as a missing login, it refused, or it took over a minute to be ready. | Run the command in a terminal and fix what it says. If it needs a variable, add `--env`.                                                       |
| `protocol`           | The agent sent something this page can't read. Your own agent must speak ACP.                      | Your agent's answer isn't valid ACP.                                                                                                               | Check that the command starts its ACP mode.                                                                                                    |

## Limits

Each is for one run. A run that reaches one stops there.

| Limit        | Demo          | Your agent     |
| ------------ | ------------- | -------------- |
| Message      | 8 KiB         | 32 KiB         |
| Output       | 64 KiB        | 1 MiB          |
| Steps        | 8 model turns | 200 tool calls |
| Time         | 30 seconds    | 10 minutes     |
| Runs at once | 1             | 1              |

These limit what the page runs and shows. They don't limit what your agent
spends or changes in the meantime.

The page shows text, tool calls and results. It doesn't show an agent's
thoughts, plans, images or usage, and says only that a call failed, not why. It
keeps no history: a reload clears it.

## Protocol

### The bridge and your agent

ACP version 1: JSON-RPC 2.0, one message per line, on your agent's stdin and
stdout. The bridge uses `@smthrs/agent`'s [`Acp`](./external-agents.md#drive-an-acp-agent)
client.

| Method                       | From   | When                                                                 |
| ---------------------------- | ------ | -------------------------------------------------------------------- |
| `initialize`                 | Bridge | Your agent starts. The bridge offers no file system and no terminal. |
| `session/new`                | Bridge | Next, with the folder as `cwd` and no MCP servers.                   |
| `session/prompt`             | Bridge | Each message, as one text block.                                     |
| `session/update`             | Agent  | Text and tool calls, as they happen.                                 |
| `session/request_permission` | Agent  | Your agent asks. The bridge answers by the [setting](#permissions).  |
| `session/cancel`             | Bridge | The page stops the run, or the run reaches a limit.                  |

Any other request from your agent gets the JSON-RPC error `-32601`.

### The page and the bridge

One WebSocket at `ws://127.0.0.1:7717/v1` with the subprotocol
`smithers-agent-bridge.v1`. Each frame is one JSON object as text. A frame with
an unknown type or field closes the connection.

The page sends:

```jsonl
{"type":"pair","code":"k3wq8zr5tnca"}
{"type":"run","request":{"id":"run-1","prompt":"List the tests in this folder"}}
{"type":"cancel","id":"run-1"}
```

The bridge sends `paired` or `refused`, then the events of each run: one
`started`, any number of `text`, `call` and `result`, and one of `done`,
`failed` or `cancelled`:

```jsonl
{"type":"paired","agent":{"name":"my-agent"}}
{"type":"refused","code":"bridge_refused"}
{"type":"event","event":{"type":"started","id":"run-1","source":"local"}}
{"type":"event","event":{"type":"text","id":"run-1","text":"Looking."}}
{"type":"event","event":{"type":"call","id":"run-1","call":"call-1","name":"List files","input":"{\"path\":\"test\"}"}}
{"type":"event","event":{"type":"result","id":"run-1","call":"call-1","ok":true,"output":"app.test.ts"}}
{"type":"event","event":{"type":"done","id":"run-1","output":"One test file: app.test.ts."}}
{"type":"event","event":{"type":"failed","id":"run-1","code":"agent_failed","retryable":true}}
{"type":"event","event":{"type":"cancelled","id":"run-1"}}
```

## Browsers and systems

|         | Tested                                                                                                                                         | Not tested                                                    |
| ------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Browser | Chrome for Testing 159                                                                                                                         | Firefox, Safari, Edge, and every browser on a phone or tablet |
| Bridge  | Linux, Node.js 26.15.1                                                                                                                         | macOS, Windows, other Node.js releases                        |
| Agent   | The [test agent](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/test/fixtures/acp-test-agent.mjs) in this repository | Every other agent, with its login and its model               |

## Run the page yourself

You need the same checkout as for the [bridge](#connect-your-agent). Start the
page:

```bash
pnpm --filter @smthrs/agent-site dev
```

Open the address it prints. The demo works at once. To connect your agent, name
that address when you start the bridge, with no `/` at the end:

```bash
pnpm --filter @smthrs/agent-site bridge --dir /path/to/project --origin http://localhost:5173 -- my-agent --acp
```

The bridge then prints a second link, for your page.
