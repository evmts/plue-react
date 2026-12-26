/**
 * Journal installation in source order. Attach rejection handlers immediately,
 * even to a receipt queued behind an earlier pending installation.
 *
 * @since 0.4.0
 */

/**
 * Reports a cursor only after its own receipt and every preceding one succeed.
 *
 * @category internal
 * @since 0.4.0
 */
export const applications = (installed: (through: number) => void, fail: (error: unknown) => void) => {
  let pending: Promise<void> | undefined
  let failed = false
  const reject = (error: unknown) => {
    if (failed) return
    failed = true
    fail(error)
  }
  return {
    observe: (through: number, receipt: true | PromiseLike<unknown>) => {
      if (receipt === true && !pending) {
        if (!failed) installed(through)
        return
      }
      const ready = Promise.resolve(receipt).catch(reject)
      const next: Promise<void> = Promise.all([pending, ready]).then(() => {
        if (!failed) installed(through)
        if (pending === next) pending = undefined
      }).catch(reject)
      pending = next
    },
    drain: () => pending ?? Promise.resolve()
  }
}
