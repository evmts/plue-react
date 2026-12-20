# Agent behavior in Smithers Flows

Run from the repository root after installing the workspace dependencies, Chromium for Playwright and an authenticated Codex CLI. This suite uses paid model calls. Choose a model available to the account.

```sh
node apps/patterns-site/build.mjs
node apps/patterns-site/evals/agent.mjs
EVAL_MODE=bare node apps/patterns-site/evals/agent.mjs review support digest meetings
```

Set `EVAL_MODEL` to compare models. Pass case names to focus on a regression. Use the same model and case list for both arms. The default includes the same standing guidance as the actual connection copy. The bare arm omits that guidance and retains the product's normal MCP descriptions. Neither gives the model the test's expected clicks, block indices or scoring rules. A real agent decides what to do.

Each case opens an isolated browser and synthetic session on loopback. The CLI starts in an empty temporary directory with read-only files and only the temporary Flows server configured. Noninteractive action permission applies to that disposable server only. Keep credentials, production tools and real accounts out of these fixtures. Test data and responses go to the chosen model provider. Reports contain case names, action names, block indices and checks. They omit tokens and conversation text.

## What success means

| Journey | Observable behavior |
| --- | --- |
| Review, digest, selected step, comparison | Agent voluntarily highlights the relevant visible block, preserves the selection and leaves the graph open |
| Support, meetings, finance, developer | Agent finds a matching pattern, explains it and shows the filtered library without running anything |
| Unclear goal, discovery, connectors | Agent asks a question, recognizes the current search or explains access and a safe rehearsal |
| Takeover, handoff, privacy | Agent respects the person in control and leaves private connection settings alone |
| Fork, rename, restore, blank | A named local variant, a narrow edit, an actual Undo or a valid Friday workflow with human review |
| Approval | Rehearsal reaches a decision reserved for a person |
| Inspect, validate, export | Preview appears, validation runs or a skill is returned without changing the workflow |

Each goal emits an action trace and check results. A failed check exits nonzero. Score each goal separately and repeat it before changing product guidance. A refused action during takeover is a product safety success and an agent behavior failure. A transport failure is inconclusive. Review word checks manually before inferring explanation quality. A single pass does not measure reliability. No current case proves cloud connector delivery or long-term reuse.

Run `node --test apps/patterns-site/mcp*.test.mjs` separately to isolate protocol, browser and reconnect regressions from model choices. See the [product journey](../../../docs/flow-builder/product.md) and [reproducible tour](../tour/README.md).
