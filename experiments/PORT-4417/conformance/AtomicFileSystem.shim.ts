/**
 * What the package's tests import as `../src/AtomicFileSystem.ts` when the
 * in-process executor is under test. Options that configure the helper process
 * itself have no in-process meaning, so those cases keep the real layer.
 */
// @ts-expect-error resolved by vitest.config.ts to the package's real module
import * as Real from "port-4417:real"
import * as InProcess from "../src/InProcessFileSystem.ts"

// @ts-expect-error resolved by vitest.config.ts to the package's real module
export * from "port-4417:real"

export const layer = InProcess.layer

interface Options {
  readonly executable?: string
  readonly concurrency?: number
  readonly timeoutMs?: number
  readonly limits?: { readonly content?: number; readonly batchSize?: number; readonly response?: number }
}

const inProcessLimits = (options: Options) => {
  try {
    const { concurrency, executable, limits = {}, timeoutMs } = options
    const own = [executable, concurrency, timeoutMs].every((value) => value === undefined)
    return own && Object.keys(limits).every((name) => name === "content" || name === "batchSize") ? limits : undefined
  } catch {
    return undefined
  }
}

export const layerWith = (options: Options) => {
  const limits = inProcessLimits(options)
  return limits === undefined ? Real.layerWith(options) : InProcess.layerWith(limits)
}
