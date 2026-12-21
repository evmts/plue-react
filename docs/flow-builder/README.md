# Smithers Flows

**Connect the agent you already use, find a recurring job worth doing and watch it run on a canvas you both control.** Flows is the cloud workflow builder and runner. Patterns is its library. The agent is the usual driver. Every step is also available by pointing and clicking.

This is the product direction from December 19–20, 2026. It applies to [Smithers Flows](https://flows.smithers.sh/) and complements [the product rulings](../../apps/mvp/docs/rulings.md). It does not change the separate personal-flow or repository authoring rules.

| Question | Read |
| --- | --- |
| What should a new user experience? | [Product journey](product.md) |
| How does a workflow choose an agent? | [Agent connections](product.md#build-up-an-agent-over-time) and [availability checks](design.md#choose-an-agent-only-when-needed) |
| How do I add a flow to my project? | [Copy the installation prompt](../../apps/mvp/docs/features/patterns-studio.md#add-a-flow-to-your-project) |
| What should the user see during execution? | [Canvas and interaction states](design.md) |
| How do we find and recommend useful workflows? | [Pattern research and selection](catalog-research.md) |
| What should each connector do and how do we check it? | [Fifty connector specifications](connectors.md) |
| Which Smithers features are available in Flows? | [Feature map and recommendations](feature-map/README.md) |
| What can I try today? | [Editor and agent guide](../../apps/mvp/docs/features/patterns-studio.md) and [installed example guide](../../apps/mvp/docs/features/flows-live-host.md) |
| Where did the options come from? | [Prior research](research.md) and [decision history](decisions.md) |

## What counts as success

The first useful moment is a result the person recognizes as relevant to their work. The stronger signal is choosing the same flow again with new input. Count the first useful result and repeat use separately. Distinguish demonstrations, real runs and reused results. A connected agent, an opened diagram and an exported file each tell us something different from a job completed.

## Current boundary

The editor already supports a live agent session, manual editing, pattern insertion, simulated runs, model responses and step inspection. Some examples have installed programs. That count measures browser readiness only. A chosen trigger, exported skill or live editor connection alone does not activate a schedule, grant access to a service or make the user's local tools available to Smithers.

The live editor also supports a separate agent pointer, takeover and named variants stored in this browser. See the [agent behavior evals](../../apps/patterns-site/evals/README.md) and [reproducible product tour](../../apps/patterns-site/tour/README.md).

**Export skill** opens **Add to project**. The editor, command line and MCP can produce the same prompt. The receiving agent performs the project changes. The [connector action guide](../../packages/smithers/agent/integrations/docs/guides/connectors.md) covers the first operation for each of fifty services. Hosts supply authorized connections. Listing an action does not establish live access.

On a first visit, choose an agent, browse Patterns or explore the sample. After pairing through that welcome screen, the first live agent request opens Patterns. The prompt asks for a relevant suggestion or a question about recurring work.

Reliable personalized suggestions, automatic agent selection in the editor, monitoring a remote run on the canvas, persistent step histories and creating evaluations from results are product goals. Check the guides for current availability.
