/**
 * `@smthrs/harness-detect` — which coding-agent CLIs this machine has, and
 * which account each one is signed into.
 *
 * Every host read is injected as a {@link HarnessHost}, so the table is a
 * pure function of a machine's files, environment and `--version` output.
 * The package spawns nothing and touches no filesystem itself: a runtime
 * adapter (Bun, Node, a test fixture) supplies the host.
 *
 * @since 0.1.0
 */

export { ACCOUNT_MAX_LENGTH } from "@smthrs/rpc/LocalApp"
export { detectHarnessesWith } from "./Detect.ts"
export {
  decodeJwtClaims,
  DETECTORS,
  harnessModels,
  harnessModelSpec,
  OPENCODE_CEREBRAS_MODEL,
  OPENCODE_KIMI_MODEL
} from "./Detectors.ts"
export type { Detector, HarnessModels, Signal } from "./Detectors.ts"
export { sanitizeDisplayText } from "./DisplayText.ts"
export { findBinary, harnessCandidateDirs } from "./HarnessHost.ts"
export type { HarnessEvidence, HarnessEvidenceTable, HarnessHost, HarnessId } from "./HarnessHost.ts"
export {
  modelProbeEnv,
  parseVersionLine,
  PROBE_ENV_KEYS,
  probeEnv,
  VERSION_MAX_LENGTH,
  VERSION_TIMEOUT_MS
} from "./Probe.ts"
export { selectHarness, selectHarnessWith, SUBSCRIPTION_HARNESS_IDS } from "./Select.ts"
export type {
  HarnessReadiness,
  HarnessSelection,
  HarnessSelectionRequest,
  ReadinessBlocker,
  ReadinessUnknown
} from "./Select.ts"
