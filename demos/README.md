# Smithers Narrated Feature Demos & Release Review Studio

Dependency-tracked, automatically re-recorded, narrated feature demo videos, 6-pillar (A–F) verification matrix, Cloudflare R2 publisher, fast agent lookup CLI, and self-contained Release Review Studio built as first-class Smithers targets.

- **Granular Cache Invalidation**: Every demo declares only its own feature source files (`featureSrcs`). Unrelated edits are 100% cache hits; modifying a feature automatically invalidates and re-records only its demo.
- **Four First-Class Adapters**: `vhs` (CLI/TUI), `ui` (Playwright Web UI), `api` (live API/SDK/MCP E2E), and `code-walkthrough` (syntax-highlighted 1080p code reading slides).
- **6-Pillar Verification Matrix (`//demos:verificationMatrix`)**: Emits `demos/verification-matrix.json` across all 11 major Smithers end-user flows with live filesystem verification of evidence paths, 18-repo benchmark corpus summaries, and demo freshness tracking.
- **Cloudflare R2 Publisher & Agent Lookup CLI**:
  - `node --experimental-strip-types demos/harness/r2-sync.ts --dry-run` emits a deterministic content-addressed `demos/out/r2-manifest.json` upload plan & URL index (Alchemy `Cloudflare.R2.Bucket` convention; live S3v4 publish when `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` are set).
  - `node --experimental-strip-types demos/harness/lookup.ts <flow-id-or-query> [--json]` returns exact A–F verification status, R2/local video URLs, code highlights, benchmark stats, and narration transcripts in 1 command.
- **Release Review Studio (`//demos:reviewApp`)**: Builds `demos/out/review-app/index.html` (works both directly via `file://` and via `demos/review-app/serve.ts` or Cloudflare Workers via `demos/review-app/alchemy.run.ts`).

## Quick Commands

```bash
# Build 6-pillar verification matrix, R2 dry-run manifest, and Release Review App
smthrs build //demos:verificationMatrix //demos:r2Manifest //demos:reviewApp

# Serve the Release Review App locally with MP4 Range seeking
node --experimental-strip-types demos/review-app/serve.ts --port 4178

# Query any user flow or video from the terminal / AI agent
node --experimental-strip-types demos/harness/lookup.ts ci-inventory --json
```

## Add Demo #2..#32 (10-Line Contract)

1. Create `demos/features/<id>/demo.json`, `narration.json`, and your adapter entry (`record.tape`, `script.mjs`, `e2e.ts`, or `walkthrough.json`).
2. Add one `SmithersDemo(...)` target in `demos/PACKAGE.ts` naming ONLY that feature's `featureSrcs`:

```ts
const myFeature = SmithersDemo({
  id: "my-feature",
  summary: "Narrated demo of my feature.",
  featureSrcs: [
    "packages/my-pkg/src/entry.ts",
    { cwd: "packages/my-pkg", globs: ["src/my-feature/**"] }
  ]
})
```

3. Register `{ id: "my-feature", target: myFeature }` in `catalog` and `targets` inside `demos/PACKAGE.ts`.
4. Build & verify with `smthrs build //demos:myFeature`, `smthrs build //demos:catalog`, and `smthrs build //demos:reviewApp`.
