// First setup file of every test. afterAll hooks run in reverse order, so the
// first one registered runs after every hook of the test itself.
import { afterAll, expect } from "vitest"

const probe = globalThis.__witness
if (probe) {
  probe.arm()
  afterAll(() => probe.flush(expect.getState().testPath))
}
