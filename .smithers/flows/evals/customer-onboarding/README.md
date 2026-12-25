# `evals/customer-onboarding` — Dogfooded Smithers Cloud Eval Workflow

Run our tiered 100-repo Customer-Persona Onboarding Eval Waves (`10 repos at a time`) as a durable, resumable parallel Smithers workflow on **Smithers CI Cloud**, **Cloudflare Sandboxes (`cfbox`)**, or zero-network **`dry-run`** mode.

## 3-Line Declarative Configuration

Every field has sane defaults (`wave: 1`, `concurrency: 10`, `runtime: "smithers-cloud"`, `maxDurationMinutes: 60`, `maxBudgetMicroUsd: 1_000_000`, `resume: true`):

```json
{
  "wave": 1,
  "concurrency": 10,
  "runtime": "smithers-cloud",
  "maxDurationMinutes": 60,
  "maxBudgetMicroUsd": 1000000,
  "resume": true
}
```

## 1-Line Launch Commands

### Wave 1 & Wave 2 on Smithers CI Cloud

```sh
# Wave 1 (10 core benchmark & anchor monorepos in parallel)
smthrs flow start evals/customer-onboarding --data '{"wave": 1}'

# Wave 2 (10 benchmark remainder & public inventory core repos)
smthrs flow start evals/customer-onboarding --data '{"wave": 2}'

# Run the auto-promoted 10 hardest default-10 repos
smthrs flow start evals/customer-onboarding --data '{"tier": "default-10"}'
```

> **Smithers Cloud auth prerequisite:** Configure your Cloud origin and sign in (`smthrs config set api_origin https://smithers.sh && smthrs auth login`, or export `SMITHERS_API_ORIGIN` + `SMITHERS_TOKEN`) and supply an active prepaid or sponsored fork ID via `SMITHERS_CLOUD_SANDBOX_ID` (or `"cloudSandboxId": "cloud-..."` in `--data`; see `apps/sh/AGENT-CI.md`).

### Wave 1 & Wave 2 on Cloudflare Sandboxes (`cfbox`, Linux `smthrs-observe`)

```sh
# Wave 1 on isolated Cloudflare Sandboxes via MacBook Pro cfbox
smthrs flow start evals/customer-onboarding --data '{"wave": 1, "runtime": "cfbox"}'

# Wave 2 on Cloudflare Sandboxes
smthrs flow start evals/customer-onboarding --data '{"wave": 2, "runtime": "cfbox"}'
```

> **cfbox prerequisite:** Runs `~/.vibe-orch/bin/cfbox` over Tailscale SSH on `williams-macbook-pro-2.tailb2be76.ts.net` (requires `CFBOX_TOKEN` or macOS Keychain `cfbox/CFBOX_TOKEN`). Never forwards host secrets via `--env-pass`, and strictly refuses `eliza`/`elizaOS` repos and decommissioned Latitude hosts (`nyc-01`, `nyc-02`).

### Zero-Network End-to-End Dry-Run

```sh
smthrs flow start evals/customer-onboarding --data '{"wave": 1, "runtime": "dry-run"}'
```

## Durable 3-Stage Architecture

1. **`SelectWave`** (`evals/customer-onboarding/select-wave`): Loads `packages/ci/evals/customer-onboarding/corpus-100.json`, enforces zero-`eliza`, zero-Latitude, and Cloud budget guardrails (`67 micro-USD/s + 180s headroom + overhead`), and writes per-repo Zero-Knowledge prompts + `plan.json`.
2. **`EvaluateWave`** (`evals/customer-onboarding/evaluate-wave`): Fans out up to `concurrency` (default `10`) parallel durable `EvaluateRepo` nodes via `Node.all`. Each repo executes:
   - Start timing before checkout. In cfbox, checkout and a pinned private install overlap.
   - Inspect the generated graph with `apply --check --json`. Previews without JSON support use inventory and generation in a separate worktree. Other errors stop the run.
   - In cfbox, keep the CLI launcher separate from the workflow tools. A single numeric Node or pnpm request for a job can be installed and checked in a private directory before replay. For pnpm setup without a version, use the manifest pin when available. Record elapsed time through tool setup. Separate conflicting versions into different environments and reject any remaining reported mismatch.
   - Run one measured pair after warmup. Require passing results, complete job coverage, matching verdicts and no unexplained skips. Use `commitsToMeasure: 10` to extend a valid pilot. Keep slow pairs.
   - Report checkout, install, elapsed through graph preparation and elapsed through first verified pair. Timings exclude container provisioning. Agent onboarding includes graph review and edits. Automated cfbox runs cover the generated graph only. Their mechanical ratings are capped at 3 and record observed miss reasons for later investigation.
   - Compare the median of per-repo P50 ratios. Count regressions and repositories at or above 10× separately. Missing, repeated, simulated and invalid measurements cannot establish fleet speedup.
   - atomic per-repo checkpoint write (`checkpoints/<owner>__<repo>.json`). If a 30–60 min Cloud wave pauses or restarts mid-flight, re-running with `resume: true` skips completed repos and executes only unfinished ones.
3. **`AggregateAndPublish`** (`evals/customer-onboarding/aggregate-and-publish`): Aggregates all repo reports via `packages/ci/evals/customer-onboarding/aggregate.ts` and writes:
   - `summary.md` — human-readable per-repo scorecard table (elapsed time, Cloud cost, 1–5 buy score, P50 speedup, top False Cache Miss cause) + wave rollup + `default-10` promotion suggestions
   - `summary.json` — full wave telemetry and aggregate metrics
   - `reports.jsonl` — newline-delimited `CustomerEvalReport` records
   - `review-app-feed.json` — SHA-256 content-addressed manifest ready to publish to R2 and `demos/review-app`
