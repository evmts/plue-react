---
name: smithers-factory
description: Design, implement, or evaluate a Smithers code generation factory in VibeLang. Use for parallel agent-authored files, test-first generation, bounded models and repairs, incremental reuse, or verified cost per passing build.
metadata:
  version: "1.0.0"
---

# Build a test-first factory

Start from [the VibeLang starter](assets/starter.vibe). Read [agent runtime guidance](../smithers-agent-runtime/SKILL.md) when binding the host. Use the workspace version of @smthrs/agent with AgentFiles.pipeline and GenerationEvidence.summarize. Confirm the exports before using a published version.

1. Define success outside the prompt. Pin sources, fixtures, toolchain, trusted check IDs, and output identity. Exclude hidden tests, credentials and reference solutions from model inputs. Reject missing, empty, stale, substituted or unbuilt outputs.
2. Write manifests, deterministic fixtures, mocks and the integration skeleton locally. Compile a small shared interface on its own. Give every consumer the actual declared source. Keep stubs outside final outputs and fail if one survives.
3. Give independent authors separate docs, tests and implementation jobs with distinct output paths. Start each feature's docs after the contract docs. Let its tests depend on its own docs and the compiled contract. Run a cheap local check as each implementation arrives. Block only integration on all modules. Preserve order for dependent edits, merges and irreversible effects. Require a matching historical receipt for external effects and omit live capabilities during replay.
4. Use AgentFiles.route with explicit seats. Use a fresh context for tests and review. Reserve spend before each call, reconcile actual usage and stop on missing accounting. Bound aggregate dollars, attempts, time and concurrency. Prioritize the critical path. Only a reproducible check failure may trigger a repair. Preserve the original failing input and diagnostics. Never give the repair author hidden answers.
5. In the sandbox mount only declared inputs and owned writable files. Reject symlinks and path escapes. Disable network, unsafe plugins, host credentials and candidate build scripts. Use trusted compiler invocations. Store outputs through the artifact store and journal GenerationEvidence. Verify exact recipe and raw bytes on reuse. Bind each repair separately and repeat all affected checks.
6. Record raw compile before repairs, elapsed time, model, tokens, cost, cache, repairs and gate results. Use null for missing measurements. Feed topologically ordered rows to GenerationEvidence.summarize with independently pinned candidate digest and mandatory checks. Report total spend across failures divided by actual accepted builds, undefined for zero passes.
7. Test the graph with Graph.build and a delayed independent sibling. Replay with zero provider calls. Change one input and verify invalidation. Exercise seeded properties with @smthrs/fuzz, retain shrunk failures, replay the corpus and prove a mutant fails. Compare against a trusted oracle. Exercise concurrent edits, restart, deterministic reruns and a measured performance budget. Keep scripted transport results separate from native acceptance.

Inspect `dependsOn` after `Plan.compile({ planId, flow: flow.name, nodes: Graph.drafts(graph) })` with the Digest service. Planned references in payloads can be absent from the preview edge list. Verify actual start order with a delayed producer and an independent slow feature. The starter uses process-local callback identity. Use measured file receipts for reuse. Before promising portable plan identity, test `Graph.build(flow, {}, { callbackIdentity: "stable" })` with all semantic captures declared.

Provider budget checks may occur after a whole turn. Reserve for context, input, cached writes and bounded output before dispatch. Reconcile failed turns too. Only a provider-enforced ceiling guarantees a hard dollar limit.
