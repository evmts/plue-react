// Only for the paired native-windows.yml jobs. Each runs the full suite, and
// native-coverage.mjs requires every counter across both reports. Local and
// single-host runs use the package config and its original thresholds.
import config from "../vitest.config.ts"

const { thresholds: _thresholds, ...coverage } = config.test!.coverage!
export default { ...config, test: { ...config.test, coverage } }
