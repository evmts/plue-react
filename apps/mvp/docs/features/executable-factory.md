# Run the Factory change stack

**Git records how you built it. Mythical history is how you’d build it again, knowing what you know now.** It is an editable stack of rules. You can simplify those rules as you learn more and run them to see if they still produce the same files. Edits create revisions. Restoring an old rule creates another revision. Git and previous build evidence remain intact.

Consider an isolated test that fails because some files are missing. You could save the list of missing files. When the test changes, that list will need another edit. Instead, keep the rule that explains the list. Follow each import, then follow the imports in those helpers. An agent can apply the same rule to the next change. Independent checks catch a rule that is too narrow or too broad.

## Find your way around

- **Code** opens the pinned Git snapshot. Open a directory, select a tracked file or press **t** to search paths. Source previews link back to rules that name the file as an input or witness. Browser history and reload preserve the selected path and tab. The local branch name or a matching main ref labels the snapshot. The commit ID identifies the exact input.
- On **Code**, collapse the illustrated introduction with the chevron to make more room for files. The browser remembers this layout when local storage is available. **Mythical history** always shows the full introduction. In the **Factory** sidebar, select a stage to inspect what it does and open a recent run.
- **Issues** and **Pull requests** open the original GitHub project when its remote is recognized. The local **Reviews** queue applies to Factory outputs.
- **Mythical history** shows the rules in dependency order. Switch to **Git commits** to see the last 50 first-parent commits. Directory rows show the latest touch found in up to 1,000 local first-parent commits. Shallow boundaries and older changes can leave that column empty.
- The initial appearance follows your system. Use the sun or moon in the header to switch appearances. The browser remembers your choice for this local address when storage is available. The skyline changes with the theme. Build status always appears separately as text.
- **Actions** keeps the run log. **Factory** shows the execution graph. **Outputs** shows generated files and the comparison with the original tree. **Agents** shows revisions and runs from the CLI and MCP.
- On the command line, use `browse [PATH]` and `find TEXT` with the installed host. The browser and CLI both read committed Git objects. No working files, symlink targets or credentials from remote URLs are returned. Text previews are limited to 512 KiB. Language percentages use the byte counts of recognized source extensions in the snapshot.

## Start on Smithers

Use a trusted checkout of Smithers, Git, Node 26 and npm. From the repository root, install the collector in a new directory outside the checkout. This copies the host, flow and browser assets and installs pinned public Smithers packages separately from the monorepo.

```sh
node apps/mvp/scripts/factory/setup.mjs ../factory-host
node ../factory-host/factory.mjs build
node ../factory-host/factory.mjs serve
```

Open the private review link printed in your terminal. It binds the current tab to the running reviewer session. The plain address `http://127.0.0.1:4147` can edit and build, but cannot accept revisions. Restarting the server rotates the review link. Use `--port` to choose another port.

1. Open **Code → Commits** to see Git history. Switch to **Mythical history** and open **Resolve migration validators**. Inspect its source paths, linked fix and acceptance criteria.
2. Amend `collect transitive` to `collect direct`, save and rebuild. At the original Smithers revision, direct imports miss 12 files. Open the failed run for the missing paths.
3. Expand the original revision, restore it, and rebuild. Choose **Compare two builds** on the Code tab to inspect the missing paths. It appears after a direct-import failure and a later passing transitive revision on the same commit and toolchain. A matching input packet can reuse its file. The checks still run. Open **Generate the CI impact map → Output** for the JavaScript module.
4. Review each output and its checks. Accept revisions individually, then open **Outputs → Export stack**. A new revision, changed parent evidence, changed Git commit or different toolchain invalidates affected approvals.

The four input recipes cover replay documentation, customer onboarding fixtures, migration validators and registry changelog citations. They compare generated input sets with independent sections of checked-in package declarations. The fifth recipe turns the results into a JavaScript lookup table. An upstream change to those declarations can break the check. Revisit the rule or declaration boundaries in that case.

## What runs

- `.smithers/flows/factory/stack.json` seeds a worktree once. Use `--repo PATH` to target another trusted Git checkout and optionally `--stack PATH` on first use. Start with no changes if neither manifest exists. To replay another manifest independently use another Git worktree.
- **New change** accepts a literal file template, optional required text and references like `{{impact}}` to earlier outputs. CLI and MCP specs start with `emit` and a newline. Source recipes also support `collect direct`, `collect transitive`, `collect citations`, `index by path` and `index by target`. Collection follows supported literal paths. It is not a language resolver or a dynamic dependency tracer.
- Smithers Flows runs the data-only `factory/Produce` action. A fresh Smithers CI workspace checks `//:verify` with target caching disabled. It checks file integrity, nonempty bytes, required text, JSON parsing, JavaScript syntax and erasable TypeScript syntax as applicable. JSX is unsupported. Other extensions are text. Generated code never runs in this gate. A passing build says nothing about the rest of the repository's test suite.
- Local limits are 64 ordered recipes, 512 KiB per file and 128 source paths per recipe. The reviewer sees the current output. The run snapshot preserves its exact recipes, files, check outcomes, timing and digests. `status` includes the last 60 runs. `run REQUEST` looks up any stored request.
- The worktree Git directory contains `smithers-factory/factory.db` for journal entries, revisions, reviews and runs, and `engine.db` for the Flows runtime. A host exit during a run leaves evidence the next process marks failed. Start a new request to recover using eligible cached results.

## Reproduce the tracked declarations

Open **Outputs → Compare tree IDs** after a successful Smithers build. In **Output**, each of the four collectors shows the exact TypeScript it generated. **Actions** retains the comparison at the tested commit. The CLI and the MCP runs projection return the same `proof` record.

A collector can opt into exact reconstruction with `declaration` set to `paths` for the nested literal arrays in the CI package, or `files` for the top-level `Smithers.file` lists. Each uses a fixed comma convention. Set `indent` to 2–32 spaces and use `wrapper` for a qualified function name such as `S.file` with the files style. Closing brackets use two spaces less indentation for that style. The renderer takes only formatting options, the destination path and the computed path list. It does not receive the expected block. The assembler removes the spans between the configured markers, preserves unmanaged text and inserts the generated blocks together. Overlap, formatting drift and even a single differing byte fail verification.

Factory computes Git blob IDs for the assembled sources, removes their entries from a temporary index of the pinned tree and inserts the recomputed IDs with the original modes. It stores candidate blobs in a temporary object directory and compares the resulting tree ID to Git and includes the complete reconstructed sources in the fresh syntax and integrity check. On mismatch the run records both IDs and identifies each affected block with its first differing line. Temporary objects disappear after the comparison. Four blocks across three tracked files are generated. Other source bytes come from the base commit. A matching tree measures reproduction of these blocks. It does not measure the ability to predict a new product requirement or run every package test. The separate generated impact map is outside this comparison.

The stack seeds a worktree once. To try new declaration rules from a newer checkout without disturbing an older local stack, start with a fresh worktree.

## Export

```sh
node ../factory-host/factory.mjs export ../accepted
node ../factory-host/factory.mjs tree
```

`export` requires a new directory. It writes `files/`, the portable `stack.json` and `evidence.json`. Reproduced source files are written under `reconstructed/` after another comparison. `tree` builds a Git tree object from the pinned commit, the manifest at `.smithers/flows/factory/stack.json` and the accepted files under `factory-output/`. Compare it with `git diff HEAD TREE_ID`. It leaves the index, working files and branches alone. When a repository has no changes in its stack, `tree` returns the untouched base tree. An unreferenced tree is subject to Git garbage collection. The rest of the repository comes from Git.

## Connect an agent

Choose **Connect agent** and copy the stdio configuration into your MCP client. The CLI, browser and stdio server use the same Smithers App Core catalog. The inspector calls the live MCP adapter. Use the same worktree for all clients.

```sh
node ../factory-host/factory.mjs factory/changes --key migration
node ../factory-host/factory.mjs factory/repository
node ../factory-host/factory.mjs mcp
```

Use `factory__repository` for the current edition, `factory__changes` for the recipe and revision, and `factory__amend` with a string revision. Read the new edition before `factory__rebuild`. Supply a unique request key. Read `factory__runs` with that key and `factory__artifacts` with the change ID. The same request key represents one build. Only a reviewer can accept the exact checked output through the host strip.

This is a single-user collector. Keep the review link private. Processes with access to your terminal, browser profile or writable Git directory share the local trust boundary. Do not proxy the server onto a network or give an untrusted agent shell access. Give it only the MCP transport. The collector never sends repository data to a model.

## Hosted Factory

`node ../factory-host/factory.mjs feed` prints a [repository feed](feeds.md) payload. A configured collector can post it to the repository's feeds endpoint. The new `factory-stack` document is maintainer-only. It contains the commit, edition, run metrics and change metadata, excluding recipe bodies and generated content. **Factory → Now** draws that snapshot alongside any existing collector. Posting is explicit. The hosted view cannot read local Git files or accept a local revision.

## Verify

With the collector installed, install Playwright 1.66.0 in its installation directory and its Chromium browser. With jj available, run the following from a clean Smithers checkout. The browser test uses its own detached worktree and tests the checked-in Smithers example.

```sh
node --test --test-concurrency=1 ../factory-host/apps/mvp/scripts/factory/*.test.mjs
```

The plugin's view-model assertions live in `plugins/factory/src/model.test.ts`.
