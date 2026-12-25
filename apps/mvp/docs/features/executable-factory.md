# Run the Factory change stack

Factory keeps two histories side by side. Git records what happened. **Mythical** keeps the ordered rules that explain how to produce files today. Amending a rule adds a revision in place. Restoring an old rule creates another revision. The older evidence stays with the earlier run.

## Start on Smithers

Use a trusted checkout of Smithers, Git, Node 26 and npm. From the repository root, install the collector in a new directory outside the checkout. This copies the host, flow and browser assets and installs pinned public Smithers packages separately from the monorepo.

```sh
node apps/mvp/scripts/factory/setup.mjs ../factory-host
node ../factory-host/factory.mjs build
node ../factory-host/factory.mjs serve
```

Open the private review link printed in your terminal. It binds the current tab to the running reviewer session. The plain address `http://127.0.0.1:4147` can edit and build, but cannot accept revisions. Restarting the server rotates the review link. Use `--port` to choose another port.

1. Open **Git** to see the last 50 first-parent commits. Return to **Mythical** and open **Resolve migration validators**. Inspect its source paths, linked fix and acceptance criteria.
2. Amend `collect transitive` to `collect direct`, save and rebuild. At the original Smithers revision, direct imports miss 12 files. Open the failed run for the missing paths.
3. Expand the original revision, restore it, and rebuild. A matching input packet can reuse its file. The checks still run. Open **Generate the CI impact map → Output** for the JavaScript module.
4. Review each output and its checks. Accept revisions individually, then open **Files → Export stack**. A new revision, changed parent evidence, changed Git commit or different toolchain invalidates affected approvals.

The four input recipes cover replay documentation, customer onboarding fixtures, migration validators and registry changelog citations. They compare generated input sets with independent sections of checked-in package declarations. The fifth recipe turns the results into a JavaScript lookup table. An upstream change to those declarations can break the check. Revisit the rule or declaration boundaries in that case.

## What runs

- `.smithers/flows/factory/stack.json` seeds a worktree once. Use `--repo PATH` to target another trusted Git checkout and optionally `--stack PATH` on first use. Start with no changes if neither manifest exists. To replay another manifest independently use another Git worktree.
- **New change** accepts a literal file template, optional required text and references like `{{impact}}` to earlier outputs. CLI and MCP specs start with `emit` and a newline. Source recipes also support `collect direct`, `collect transitive`, `collect citations`, `index by path` and `index by target`. Collection follows supported literal paths. It is not a language resolver or a dynamic dependency tracer.
- Smithers Flows runs the data-only `factory/Produce` action. A fresh Smithers CI workspace checks `//:verify` with target caching disabled. It checks file integrity, nonempty bytes, required text, JSON parsing, JavaScript syntax and erasable TypeScript syntax as applicable. JSX is unsupported. Other extensions are text. Generated code never runs in this gate. A passing build says nothing about the rest of the repository's test suite.
- Local limits are 64 ordered recipes, 512 KiB per file and 128 source paths per recipe. The reviewer sees the current output. The run snapshot preserves its exact recipes, files, check outcomes, timing and digests. `status` includes the last 60 runs. `run REQUEST` looks up any stored request.
- The worktree Git directory contains `smithers-factory/factory.db` for journal entries, revisions, reviews and runs, and `engine.db` for the Flows runtime. A host exit during a run leaves evidence the next process marks failed. Start a new request to recover using eligible cached results.

## Export

```sh
node ../factory-host/factory.mjs export ../accepted
node ../factory-host/factory.mjs tree
```

`export` requires a new directory. It writes `files/`, the portable `stack.json` and `evidence.json`. `tree` builds a Git tree object from the pinned commit, the manifest at `.smithers/flows/factory/stack.json` and the accepted files under `factory-output/`. Compare it with `git diff HEAD TREE_ID`. It leaves the index, working files and branches alone. An unreferenced tree is subject to Git garbage collection. The rest of the repository comes from Git.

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
