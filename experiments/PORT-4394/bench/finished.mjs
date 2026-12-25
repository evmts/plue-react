// Vitest reporter: write down each test file the moment it ends, so that a
// killed run still tells which files finished.
import { appendFileSync } from "node:fs"

const put = row => appendFileSync(process.env.FINISHED, JSON.stringify(row) + "\n")
export default class {
  onTestModuleEnd(module) {
    const d = module.diagnostic()
    put({ file: module.moduleId, ok: module.ok(), ms: Math.round(d.setupDuration + d.collectDuration + d.duration) })
  }
  // A file can pass and still break the run with an error outside its tests.
  onTestRunEnd(_modules, errors) { put({ ended: true, broken: errors.map(e => e.VITEST_TEST_PATH ?? null) }) }
}
