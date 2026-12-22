# Example Evidence Workflow

Verifies terminal, UI, and API examples produce expected output, capturing
screenshots and responses as auditable evidence.

## Prerequisites

- Node 26.15.1, pnpm 11.25.0
- `pnpm install --frozen-lockfile`
- `pnpm exec playwright install chromium`
- vhs, ttyd, ffmpeg installed
- `smithers-jj-export` built

## Running

Full flow (waits for completion):

```
node packages/smithers/bin/smithers.mjs flow start example-verify --data '{}' --wait
```

`pnpm exec smthrs` is a shorthand that resolves the locally-installed
`smithers` binary via the pnpm workspace — it is equivalent to running the
`bin/smithers.mjs` entry point directly.

Direct CLI (force a single example through the flow):

```
node packages/smithers/bin/smithers.mjs flow start example-verify --data '{"only":"health-check","force":true}' --wait
```

Force all examples:

```
smthrs flow start example-verify --data '{"force":true}' --wait
```

Force specific examples by comma-separated IDs:

```
smthrs flow start example-verify --data '{"only":"health-check","force":true}' --wait
```

Tick mode (re-capture interval-based examples that are due):

```
smthrs flow start example-verify --data '{"tick":true}' --wait
```

## Policy

Each example declares a policy controlling when it is captured or reused.
No cron job or external scheduler is installed.

- **Normal invocation** (no flags) — captures the example if no artifacts
  exist or the artifact content-hash has changed; otherwise reuses the
  existing evidence. Manual-only examples are captured on first run, then
  reused on subsequent normal invocations.
- **`--tick`** — skips `manual`-only examples entirely. For examples with
  `everyMs`, re-captures if the interval has elapsed since `capturedAt`;
  otherwise reuses (the original `capturedAt` is retained on reuse). Checks
  `changePaths` hashes and re-captures on mismatch regardless of timer.
- **`--force`** — overrides all policy; always re-captures the targeted
  examples. Combine with `only` to force a subset.
- **`changePaths`** — listed files are content-hashed. A hash mismatch
  triggers re-capture on any invocation mode.

## Evidence

Successful runs write artifacts into `.flows/example-verify/`.

Top-level files:

- `report.json` — array of per-example results from the most recent run.
- `state.json` — map of example ID → `StoredEntry` with `capturedAt`,
  `artifactDigest`, and `changePaths` hashes.

Per-example directory (`.flows/example-verify/<id>/`):

- Terminal: `output.gif`, `output.txt` (captured text).
- UI: `<label>.png` per checkpoint (e.g. `full-viewport.png`,
  `main-crop.png`).
- API: `request.json`, `response.json`. The `x-request-id` header is
  redacted from stored evidence.

Dimensions are controlled by the manifest (1000×400 for terminal,
1024×640 for UI). Elements matching `.private` are masked before capture.
Response fields are validated against the declared `responseSchema`.

## Assertions

Each example carries a `docAssertions` array. Every entry is a substring that
must appear in both the actual captured output and this README, confirming the
documentation matches reality:

- fibonacci: `fibonacci(10) = 55` — the computed Fibonacci result printed by the CLI.
- local-heading: `Fibonacci Sequence` — the heading text rendered in the HTML fixture.
- health-check: `ok` — the status value returned by the health endpoint.

## Fixtures

The terminal tape computes fibonacci(10) = 55 in Node. The HTML page renders
the Fibonacci Sequence heading with a centered layout and a masked element
containing only SYNTHETIC_MASK_CANARY. The API server at fixtures/api-server.mjs
responds to GET /health with `{"status":"ok","uptime":42}`.

All fixture content is trusted, reviewed, and public. No pixel-level
comparison or general secret redaction is performed. Clipping uses CSS
selectors. Timing relies on waitFor selectors and explicit sleep durations.

## Exit codes

The process exits nonzero when any example:

- is **blocked** by missing tools (e.g. `vhs` not on PATH for terminal examples),
- **fails** validation (status mismatch, schema mismatch, capture error),
- has **docs drift** (a `docAssertions` substring missing from a `docPaths` file).

Remedy: install missing tools, fix the failing fixture or schema, or update
the documentation to include the expected assertion substring.

Cleanup of temporary processes (servers, browsers) runs on exit regardless.
The runner is compatible with any CI environment that provides the listed
prerequisites.

To reset evidence safely, remove the `.flows/example-verify/` directory — it
is git-ignored and contains no migrated state. Re-running the flow
regenerates all artifacts from scratch. Sample fixtures are trusted static
files checked into the repository; no external or generated data is used.
