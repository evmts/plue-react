# Runs Why

`smthrs runs why` diagnoses why a run rebuilt, what changed, where the first failure was, or why a run is waiting. Read-only: it never modifies the control store.

## Questions

| Question | Requires `--base` | Description |
|---|---|---|
| `why-rebuild` (default) | yes | Earliest observed change that correlates with the rebuild |
| `what-changed` | yes | All step-level differences between base and target |
| `first-failure` | no | First failed node and reachable downstream |
| `why-waiting` | no | Why a run is parked or waiting for approval |

## Usage

```bash
# Why did target rebuild compared to base?
smthrs runs why <target-run-id> --base <base-run-id>

# What changed between two runs?
smthrs runs why <target-run-id> --base <base-run-id> --question what-changed

# Where was the first failure?
smthrs runs why <run-id> --question first-failure

# Why is a run waiting?
smthrs runs why <run-id> --question why-waiting

# JSON output
smthrs runs why <run-id> --question first-failure --json
```

## Output

### JSON (--json)

Comparison questions return a `Diagnosis` (abbreviated; `diffs`, `baseSteps`
and `targetSteps` carry the full per-step evidence):

```json
{
  "question": "why-rebuild",
  "baseRunId": "run-abc",
  "targetRunId": "run-def",
  "flowId": "ci/build",
  "summary": "step_key_changed at compile (1 downstream)",
  "planIdentity": "changed",
  "earliest": {
    "nodeId": "compile",
    "kind": "step_key_changed",
    "baseSequence": 3,
    "targetSequence": 4
  },
  "downstream": [
    {
      "nodeId": "test",
      "observedOutcome": "built",
      "sequence": 5,
      "dependencyPath": ["compile", "test"]
    }
  ],
  "gaps": ["step keys can be run-specific"],
  "hasProjectionGap": false
}
```

Single-run questions return a `SingleRunDiagnosis`:

```json
{
  "question": "first-failure",
  "runId": "run-abc",
  "flowId": "ci/build",
  "summary": "first failure: compile",
  "evidence": [
    { "key": "first_failed_step", "value": "compile" },
    { "key": "event_sequence", "value": "4" },
    { "key": "downstream_reachable", "value": "2" },
    { "key": "downstream", "value": "test (skipped)" },
    { "key": "downstream", "value": "deploy (skipped) via test" }
  ],
  "gaps": []
}
```

### Human (--audience human, excerpt)

```
Question    why-rebuild
Base        run-abc
Target      run-def
Flow        ci/build
Summary     step_key_changed at compile (2 downstream)
Plan        changed
Cache       compile:expired@3
Earliest    step key changed at compile (seq 4)
            clean -> built  cache: hit -> expired  seq: 3 -> 4
Downstream  test(built), deploy(skipped) via test
```

## Evidence and gaps

- Step key digests are compared internally and never exposed in output.
- Raw digest values and secret fields never appear in any output.
- `planIdentity` compares recorded plan digests privately: `"unchanged"`, `"changed"`, or `"unknown"`.
- Step key changes with an unchanged plan carry an explicit caveat: step keys can be run-specific and do not prove an input change.
- Each step's `cacheTag` and `cacheSequence` show the latest observed cache decision for that step. The latest observation wins when the same digest has multiple events.
- When one side has no telemetry, `earliest` is suppressed and the summary states "cause unknown".
- When runs have multiple execution IDs, step comparison is refused with an explicit gap.
- Correlation is reported; causation is never claimed.
- Downstream nodes are labelled "reachable", not "affected".
- `why-rebuild` requires an explicit `--base` run; there is no implicit baseline.

## Errors

| Code | Cause |
|---|---|
| `missing_base` | `--base` required for `why-rebuild` / `what-changed` |
| `same_run` | Base and target must be different |
| `run_not_found` | Run ID not in the store |
| `flow_mismatch` | Base and target are from different flows |

## Data compatibility

The command reads `control.engine.event` envelopes from `flows_journal_events` in `control.db`. It requires the control schema that `NodeControl.engineDurable` creates. Older stores without `flows.engine.node-settled` events produce empty steps with an explicit gap. Missing `flows.engine.cache-provenance` alone does not suppress node evidence; it results in `cacheTag: undefined` and a "no linked cache decision; cause unknown" gap. Multiple graph execution IDs (from `plan-recorded`, `subgraph-appended`, `node-settled`, `node-invalidated`, or `cache-provenance` events) or distinct generations refuse step comparison; unrelated lifecycle events from other execution IDs are ignored.

## Public API

```typescript
import * as Why from "@smthrs/cli/diagnosis/Why"
import * as WhyRender from "@smthrs/cli/diagnosis/WhyRender"

const diagnosis = Why.diagnoseRebuild(baseEvents, targetEvents, baseRun, targetRun)
console.log(WhyRender.render(diagnosis))
console.log(JSON.stringify(diagnosis))
```

Pure functions of `ControlEvent` streams; no Effect services required. See the [library catalog](../../../../docs/libraries.md).
