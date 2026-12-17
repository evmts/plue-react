# Smithers Factory

> Replay a native chat app from saved prompts and files, then change one inbox rule and see which files need new code.

You asked a coding agent to build an inbox last month. Today the support team wants mentions at the top. Where do you make that change so it survives the next time you generate the app?

With [Smithers Factory](https://factory.smithers.sh/), you edit the instructions that produced the inbox. You keep those instructions in Git, along with the files each prompt can read and write. Smithers saves each result so a teammate can rebuild the same version without asking a model to write it again.

## Move mentions to the top

[Apron Relay](https://github.com/smithersai/apron-client-factory) is a native Mac chat app. Its factory generates the client core in Swift or Rust. Both use the same native library for windows, networking and storage.

Imagine you’re signed in as `@alex`. Three messages arrive.

| Message ID | Message | Position after the change |
| --- | --- | --- |
| 41 | The release is ready. | 2 |
| 42 | Can you check it, @alexander? | 3 |
| 43 | @alex, can you approve it? | 1 |

Only the last message moves ahead of the others. The inbox already defines how to match a whole username and how to order messages within each group. You can turn on that behavior with one edit under `features.inbox.policy` in [factory/product.json](https://github.com/smithersai/apron-client-factory/blob/main/factory/product.json).

```diff
- "prioritizeMentions": false,
+ "prioritizeMentions": true,
```

On the first Swift run with mentions first, the inbox step wrote a new file. Integration reads that file to connect the features to the app, so it ran again. The other five outputs came from the cache. The desktop checks passed.

```text
Specification (reused)
  → Contracts (reused)
      ├─ Reducer  (reused)       ─┐
      ├─ Inbox    (regenerated)  ─┤
      ├─ Composer (reused)       ─┤
      └─ Workflow (reused)       ─┘
                                  ↓
                      Integration (regenerated)
```

_Changing the Swift inbox to show mentions first reused five of seven outputs._

## Replay the recorded app

Use an Apple Silicon Mac running macOS 14 or later, Node 24, Bun and Xcode Command Line Tools. Setup downloads dependencies. The replay itself makes no model calls.

Clone Apron, choose the mentions-first inbox and inspect the plan. Use a fresh output filename if you repeat this example.

```sh
git clone https://github.com/smithersai/apron-client-factory.git
cd apron-client-factory
bun run prepare:factory
node factory/choose.mjs --inbox mentions --out .vibe/mine.json
node factory/generate.mjs --product .vibe/mine.json --plan
```

Expect `reuse` on all seven steps. The repository now includes the two files generated in the previous example. It also includes records for chronological order in Swift and Rust.

Build the Swift client, run its checks and capture eight previews with fictional messages.

```sh
node factory/generate.mjs --product .vibe/mine.json --build --preview
```

Open the previews directory printed at the end of the run. You can also follow the [run notes](https://github.com/smithersai/apron-client-factory/blob/main/NOTICE.md#how-to-inspect-the-run) to trace a file back to its prompt digest, model and inputs.

## Try a rule that has no record

Now add an inbox rule that has no pinned record and run the planner again.

```sh
node factory/choose.mjs --inbox-note "Sort messages by room title first" --out .vibe/rooms.json
node factory/generate.mjs --product .vibe/rooms.json --plan
```

You should see five steps marked `reuse`, the inbox marked `author` and integration marked `pending`. Planning makes no model calls.

| Plan | Meaning |
| --- | --- |
| `reuse` | A matching record exists. Replay checks the SHA-256 hashes and restores the exact stored bytes. |
| `author` | No record matches. Offline replay stops, and new generation requires explicit approval. |
| `pending` | An input file is missing. Smithers needs its contents before it can decide. |

Why is integration pending? Suppose you reword the inbox prompt and the model returns byte-for-byte identical code. Integration still sees the same inputs, so Smithers can reuse its saved file.

Before you approve new code, update the acceptance tests. For a room sort, decide what should happen when two rooms have the same title.

## One prompt fix for Swift and Rust

Both initial clients compiled. Both failed 6 of 30 protocol tests. Each treated a batch of room updates as a single change. Rust also kept old message IDs when a new list of resolved messages arrived. Undo couldn’t put a message back in the inbox.

We clarified those two rules once in the shared reducer prompt. In each language, Smithers regenerated the reducer and integration. Both clients passed all 30 protocol tests. Rust also passed Undo. No one edited the generated files by hand.

The [authoring report](https://github.com/smithersai/apron-client-factory/blob/c5ea0859e6a79747bf8cd3bc4fbcc0657829b8d1/factory/authoring.json) keeps the failures alongside the passing runs.

| Recorded run | Reused | Generated | Model tokens |
| --- | ---: | ---: | ---: |
| Initial Swift implementation | 0 | 7 | 308,608 |
| Switch to Rust | 1 | 6 | 302,916 |
| Correct Swift reducer requirements | 5 | 2 | 110,662 |
| Correct Rust reducer requirements | 5 | 2 | 132,291 |
| Prioritize mentions in Swift | 5 | 2 | 120,794 |

Token counts cover completed model steps. They exclude setup, failed or interrupted calls, compilation and testing. The subscription did not report dollar costs.

## How Smithers decides what stays cached

The [Apron flow](https://github.com/smithersai/apron-client-factory/blob/main/factory/ApronFactory.vibe) generates a language-independent architecture specification first. The contracts step translates it into types and interfaces for the chosen language. Switching to Rust preserved only the specification.

Four features can then run in parallel. The reducer, inbox, composer and workflow steps each get the specification, the contracts and their own part of the requirements. Each writes one file. Integration reads all four.

Before each step, Apron computes a [content key](https://github.com/smithersai/apron-client-factory/blob/main/history/software-factory/cache.mjs) with `StepKey.content`. It includes the selected requirements, prompt and system instructions, model, provider, tools, factory version, file boundaries and hashes of upstream files. Language and toolchain rules count where they apply.

**Replay restores a saved result.** Apron checks the record and file hashes against the version you checked out. A fresh model call can produce different code from the same prompt. Keep [generation receipts](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/src/GenerationEvidence.vibe) together with the files they identify.

A matching hash tells you the file is intact. Run independent tests on every build to check its behavior. For example, hold back a case like `@alexander` so you can test the boundary without giving away the answer in the prompt.

## Start with one feature

Pick a behavior you expect to revise again. Write one testable requirement and declare the files the step reads and the file it owns. If you send every requirement to every agent, one edit can invalidate the entire app.

To build your own factory, start from the [VibeLang starter](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-factory/assets/starter.vibe) and declare single-file jobs with [`AgentFiles.make`](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/src/AgentFiles.vibe). The example below assumes your model routes are configured in `seats`.

```ts
AgentFiles.make({
  name: "relay/inbox",
  reads: ["src/types.vibe", "docs/inbox.md", "test/inbox.vibe"],
  writes: ["src/inbox.vibe"],
  prompt: "Show unread mentions first. Keep each group in time order.",
  seat: AgentFiles.route(seats, "implementation"),
  system: ["Use only mounted inputs. Write only the declared output."],
})
```

Use `AgentFiles.pipeline` to connect the steps, then wrap the graph in `Flow.make`. The host supplies the models, isolates the files and records the outputs. Keep private data, hidden tests and reference solutions outside each agent’s workspace.

Use the [Factory skill](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-factory/SKILL.md) or copy the [starter prompt](https://factory.smithers.sh/#start) into your coding agent. Replay the first passing build from an empty folder. Change one rule and check which steps ran again.
