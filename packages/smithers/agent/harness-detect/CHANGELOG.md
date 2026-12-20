# @smthrs/harness-detect

## [Unreleased]

### Fixed

- OpenCode, Crush and Amp honor absolute XDG credential directories; OpenCode
  recognizes Cerebras and OpenRouter API keys consistently with model listing.
- Claude profile overrides no longer inherit another profile's account.
- Version probes preserve case-insensitive Windows `PATH` and use the selected
  platform's separators and absolute-path rules.
- Relative config overrides use the default directory, and Codex account claims
  decode without Node's `Buffer` global.

- The package imports no `node:*` module: path rules are pure string
  functions, so detection loads in a browser or a Worker. A caller that omits
  `platform` gets the rules its `home` is written in (`probeEnv` reads
  `OS=Windows_NT`) instead of the runtime's native rules.
- `parseVersionLine` cuts a long banner on a code-point boundary, so a version
  never ends in a lone surrogate.

### Security

- `findBinary` and `probeEnv` skip relative `PATH` entries, so a binary or
  interpreter planted in the cwd is never resolved.
- `--version` probes get no provider API key; `modelProbeEnv(id, source)`
  gives a model-list probe only its harness's `listCredentials`.
- `parseVersionLine` strips escape sequences and control characters and caps
  the result at `VERSION_MAX_LENGTH` (64).

### Added

- `selectHarness` and `selectHarnessWith` choose a harness for onboarding or a
  workflow on request: subscription first, a bound harness never replaced,
  metered credentials only when the request allows them, and unknowns reported
  as codes. `HarnessHost.evidence` carries what the adapter has observed.

- Extracted harness detection from `apps/app/src/bun/Harnesses.ts` into this
  package with the same public surface: `detectHarnessesWith`, `HarnessHost`,
  `DETECTORS`, `harnessCandidateDirs`, `findBinary`, `decodeJwtClaims`,
  `harnessModels`, `harnessModelSpec`, `parseVersionLine`, `probeEnv`,
  `PROBE_ENV_KEYS` and `VERSION_TIMEOUT_MS`.
- Kept the library runtime-neutral: nothing here spawns a process or reads a
  file. The Bun adapter — `Bun.env`, `Bun.spawn` for `--version`, the
  seatbelt-wrapped probe and the per-binary version cache — stays in
  `apps/app/src/bun/Harnesses.ts`.
