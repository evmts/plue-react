# Smithers Narrated Feature Demos

Dependency-tracked, automatically re-recorded, narrated feature demo videos built as first-class Smithers targets.

- **Granular Cache Invalidation**: Every demo declares only its own feature source files (`featureSrcs`). Unrelated edits are 100% cache hits; modifying a feature automatically invalidates and re-records only its demo.
- **Four First-Class Adapters**: `vhs` (CLI/TUI), `ui` (Playwright Web UI), `api` (live API/SDK/MCP E2E), and `code-walkthrough` (syntax-highlighted 1080p code reading slides).
- **Neural TTS + Fallbacks**: Uses OpenAI TTS (`gpt-4o-mini-tts`) with content-hashed audio caching when `OPENAI_API_KEY` is set, falls back to macOS `say`, and falls back to silent-with-captions on headless Linux CI.
- **Company Brain Release Review App Contract**: Every demo emits `mp4`, `gif`, `vtt`, `poster.png`, and `manifest.json`; `//demos:catalog` compiles all manifests into `demos/out/catalog.json`.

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
4. Build & verify with `smthrs build //demos:myFeature` (and `smthrs build //demos:catalog`).
