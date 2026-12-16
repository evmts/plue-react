# Smithers Factory

> Change a product requirement, reuse the code that still fits, and replay a verified version without calling a model.

Imagine you maintain a chat app. The support team wants messages that mention them at the top of the inbox. Everyone else wants messages in the order they arrived. You want to try both versions without maintaining two copies of the app.

With [Smithers Factory](https://factory.smithers.sh/), you can keep both versions as small edits to a product brief. You maintain the requirements, prompts, dependencies and tests in your repository. A Smithers flow turns them into source files you can read, compile and test.

Think of it as an **incremental compiler for software written in natural language**. A change to one requirement can leave most of the implementation untouched. Once you have recorded the outputs, you can rebuild either version from an empty folder without asking a model to write it again.

## What changes when you put mentions first?

[Apron Relay](https://github.com/smithersai/apron-client-factory) is a native macOS chat client. Its factory generates the client core in Swift or Rust. A shared native library handles the interface, networking and storage.

In the [product brief](https://github.com/smithersai/apron-client-factory/blob/main/factory/product.json), the inbox section defines what counts as a mention and how to order each group. One field turns the rule on.

```diff
  "inbox": {
    "policy": {
-     "prioritizeMentions": false
+     "prioritizeMentions": true
    }
  }
```

The first time we made this change in Swift, the inbox agent wrote a new file. The integration step reads that file, so it ran again too. The desktop checks passed. The other five steps needed no model calls.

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

## One correction for Swift and Rust

Both initial builds compiled. Both failed 6 of 30 protocol cases. The Rust client also failed an Undo check.

The shared brief left two rules unclear. A single room update can contain a batch of changes. And when the app sends a list of resolved messages, that list replaces the old one. If a message drops off the list, Undo should put it back in the inbox.

We clarified those rules once in the reducer brief. In each language, Smithers regenerated only the reducer and integration. **Both versions passed all 30 protocol cases.** Rust also passed the Undo check. The [authoring report](https://github.com/smithersai/apron-client-factory/blob/c5ea0859e6a79747bf8cd3bc4fbcc0657829b8d1/factory/authoring.json) preserves the failures alongside the fixes.

| Recorded run | Reused | Generated | Model tokens |
| --- | ---: | ---: | ---: |
| Initial Swift implementation | 0 | 7 | 308,608 |
| Switch to Rust | 1 | 6 | 302,916 |
| Correct Swift reducer requirements | 5 | 2 | 110,662 |
| Correct Rust reducer requirements | 5 | 2 | 132,291 |
| Prioritize mentions in Swift | 5 | 2 | 120,794 |

These token counts cover completed model steps in those runs. They exclude setup, failed or interrupted calls, compilation and testing. The subscription did not report dollar costs.

## How a factory flow works

The [Apron flow](https://github.com/smithersai/apron-client-factory/blob/main/factory/ApronFactory.vibe) writes a language-independent architecture specification first. The contracts step translates it into shared types and interfaces for the chosen language. That is why switching from Swift to Rust preserved the specification alone.

Four agents can then work in parallel. Each reads the specification and contracts, gets only its part of the brief and owns one output file. The composer never reads the inbox. Integration reads all four modules and connects them to the native app.

For your own factory, the [VibeLang starter](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-factory/assets/starter.vibe) shows how to declare jobs with [`AgentFiles.make`](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/src/AgentFiles.vibe). This example assumes you have configured the models in `seats`.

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

Use `AgentFiles.pipeline` to connect the shared contract, feature jobs and integration, then wrap the graph in `Flow.make`. The host supplies the models, isolates file access and records outputs. Keep the implementation prompt focused. If you pass the entire product brief to every agent, a single edit can invalidate every step.

## How Smithers decides what to reuse

Before a step runs, the Apron flow uses Smithers’ `StepKey.content` to compute a [content key](https://github.com/smithersai/apron-client-factory/blob/main/history/software-factory/cache.mjs) from the relevant requirements, prompt, system instructions, model, provider, tools, factory version, file boundaries and hashes of upstream files.

The [planner](https://github.com/smithersai/apron-client-factory/blob/main/history/software-factory/engine.mjs) can report three states.

| Plan | Meaning |
| --- | --- |
| `reuse` | A matching record exists. Replay checks the file hashes and restores the exact bytes. |
| `author` | No record matches. Offline replay stops. Generating new code requires explicit approval. |
| `pending` | An input file is missing. Smithers needs its contents before it can decide. |

Suppose you reword the inbox prompt. The inbox needs another authoring step. If the agent returns identical bytes, integration still sees the same inputs and can reuse its old result. This is how [durable flows](https://smithers.sh/docs/durable-flows/) can preserve work across edits.

A recorded output is reproducible. A new model call can give a different answer to the same prompt. Keep the [generation receipts](https://github.com/smithersai/smithers/blob/main/packages/smithers/agent/src/GenerationEvidence.vibe) and the files they identify together. A receipt links an output to the model, prompt digest, input hashes and original run.

## How to tell whether the result works

A matching hash tells you that you got the same file back. The first Swift and Rust builds show why you still need independent tests.

- Have a separate agent write tests from the brief before implementation. Hold back some cases. For example, a message for `@alexander` must never count as a mention of `@alex`.
- Give each agent only its declared inputs and writable paths. Keep credentials, hidden tests and reference solutions outside its workspace.
- Compile and test the assembled app, even on a full replay. Preserve any failure, limit repair attempts and rerun the affected checks after each repair.

## Replay the example

Use an Apple Silicon Mac with macOS 14 or later, Node 24, Bun and Xcode Command Line Tools. All seven Swift artifacts for the mentions-first inbox are recorded, so these commands run with zero model calls.

```sh
git clone https://github.com/smithersai/apron-client-factory.git
cd apron-client-factory
bun run prepare:factory
node factory/choose.mjs --inbox mentions --out .vibe/mine.json
node factory/generate.mjs --product .vibe/mine.json --plan
node factory/generate.mjs --product .vibe/mine.json --build --preview
```

Setup downloads dependencies. Use a fresh output filename if you repeat the example.

**Why does the plan show seven reused steps?** The two files that originally needed authoring are now recorded too. Apron ships verified records for both inbox orders in Swift and for chronological order in Rust. The [run notes](https://github.com/smithersai/apron-client-factory/blob/main/NOTICE.md#how-to-inspect-the-run) explain how to trace each file.

To see which steps would need new code, preview an edit with no matching inbox record.

```sh
node factory/choose.mjs --inbox-note "Sort messages by room title first" --out .vibe/rooms.json
node factory/generate.mjs --product .vibe/rooms.json --plan
```

Expect five steps marked `reuse`, `author` for the inbox and `pending` for integration. Planning calls no model. Review the change and update the acceptance tests before authorizing new generation.

## Start with one feature

Choose a feature you expect to change again. Write down one behavior you can test, the files it depends on and the files it owns. Use the [factory skill](https://github.com/smithersai/smithers/blob/main/.agents/skills/smithers-factory/SKILL.md) or copy the [starter prompt](https://factory.smithers.sh/#main) into your coding agent. Replay from an empty folder, change one requirement and check which steps ran again.
