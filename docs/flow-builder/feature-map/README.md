# Which Smithers capabilities belong in Flows?

[Browse all 165 decisions by area](inventory.md) · [Filter the feature table and inspect supporting files](features.csv)

**16 features are represented, 80 are partial and 69 have no equivalent in Flows.** These are user goals grouped across the library. A missing feature can be the right product decision. For example, managing a build cache belongs with build operations. A flow author needs to see which result was reused and why.

The biggest opportunity is making the journey from a working example to a repeatable, authorized run predictable. The [catalog](patterns.csv) contains 208 outlines. Only 21 have a matching installed program in this snapshot. The other 187 can still describe useful work. Whether a step can run in a browser depends on the implementation and the services supplied to it.

## Where to start

1. **Make one action portable from example to project.** Use a file-processing step as the pilot. Surface its action, declared FileSystem requirement, access scope and unresolved bindings in both the inspector and install plan. Offer sample files in a virtual filesystem first. The agent can reuse or add a compatible Effect layer in the target project. A real folder requires an explicit grant. Repeat installation should preserve local edits. See F01, F08, F18, P01, P02 and P22.
2. **Close the loop on a real connector.** Start with a read, then preview a write using an approved account. Show who authorized it, where it will execute and how to reconcile an interrupted write. The agent and user should see the same pending decision. See C01, C02, P13, R03 and R18.
3. **Turn one run into a useful regression check.** Show the current step and a short status. Open its history to see the original inputs, result, reuse reason and source run. Offer a fresh evaluation using recorded dependencies so a side effect is never repeated just to test a change. See H01–H06 and E01–E03, E07.
4. **Let experts inspect the exact plan without losing their place.** Preserve the read-only Code view. Next link a source line to a block and distinguish generated instructions from a bound implementation. Treat arbitrary source editing as a separate product decision. See F09, F14, F20 and R02.

## Reading the decisions

**Yes** means the named behavior is available at the stated scope. **Partial** means the editor exposes a subset, a draft, a handoff or an example with constraints. **No** means this review found no usable equivalent. A pattern name alone earns no implementation credit. The map compares capabilities and does not assert that the editor imports each referenced package.

| Decision | Count | Guidance |
| --- | ---: | --- |
| Keep | 16 | Preserve the existing experience and test its boundaries. |
| Next | 68 | Prioritize these gaps within the journeys above. Several share a single product change. |
| Later | 52 | Wait for the prerequisite or stronger user demand. |
| Link | 16 | Offer a contextual handoff to the existing surface. |
| Internal | 13 | Reuse the library behavior behind the scenes. |

## Evidence and scope

The library baseline is [c01561db](https://github.com/smithersai/smithers/tree/c01561db0ba6e72311ac025f9e676596d77584a8). Editor judgments include the accompanying changes for Code and Canvas, declared dependencies in skills and manifests, Core primitives and explicit host tool bindings. Those changes do not grant access to user files or verify that an agent has installed a service. The audit covers [the Flows editor](../../../apps/patterns-site), its exports, browser runtime and MCP controls. It is a source and product review. It does not certify hosted availability, provider credentials or runtime parity.

| Index | Coverage and interpretation |
| --- | --- |
| [Features](features.csv) | One judgment per user goal. The last two columns hold repository paths separated by pipes. For gaps the editor path identifies the nearest surface examined. |
| [Packages](packages.csv) | 74 package manifests under packages, excluding tests, fixtures, benchmarks and examples. 54 occur in the [release API baseline](../../../.smithers/flows/release/fixtures/public-api-baseline.json) and 20 are workspace packages. |
| [Import routes](modules.csv) | 1,160 concrete routes plus three no-route markers. Module mappings use a specific route or pattern. Package mappings inherit the closest package-level goal. |
| [CLI](commands.csv) | 99 rows of the [command reference](../../../packages/smithers/docs/reference/cli/README.md), retaining aliases and overlapping command groups. |
| [Provider actions](connectors.csv) | 35 reads, 13 writes and two events in the [connector guide](../../../packages/smithers/agent/integrations/docs/guides/connectors.md). Bound means the editor ships a typed binding for that operation. An embedding host can provide tools separately. |
| [Patterns](patterns.csv) | 46 primitive, 67 composite and 95 recipe cards. Core primitives currently selects the 21 installed programs across sections, including one recipe. Tool labels describe the outline and confer no permissions. |

Use the space-separated IDs in the package, module and command indexes to look up decisions in the feature table. Route counts expand wildcard exports against tracked source paths, honor explicit overrides and exclusions, and omit package metadata. The manifest is authoritative for the extra targets test-support plan route missing from the baseline. The map groups helper functions, types and internal modules with their user-facing job. It does not assign separate decisions to each symbol or count every example as a new feature.

When updating the map, compare the package manifests and release baseline, recheck the command and connector tables, and compare the catalog outlines against the installed programs. Review the actual action, permission and result path before upgrading a status. Keep IDs stable so related records continue to resolve.
