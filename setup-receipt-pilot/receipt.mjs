/** A setup receipt: what `verify` observed for the request, taken after the run settled. */
export const makeReceipt = (request, rows) => ({
  version: 1,
  check: "advanced-setup verify",
  targets: [...request.targets],
  hooks: request.hooks,
  rows: rows.map(({ target, status, detail }) => ({ target, status, detail }))
})

/**
 * Reasons the receipt does not prove the request. An empty list means it does.
 * Missing, malformed or narrower evidence never proves completion.
 */
export const receiptGaps = (request, receipt) => {
  if (receipt?.version !== 1 || receipt.check !== "advanced-setup verify" || !Array.isArray(receipt.rows)) {
    return ["no usable receipt"]
  }
  const gaps = []
  if (request.targets.length === 0) gaps.push("request names no target")
  if (request.hooks && receipt.hooks !== true) gaps.push("hooks were not checked")
  for (const target of request.targets) {
    const rows = receipt.rows.filter((row) => row?.target === target)
    if (rows.length !== 1) gaps.push(`${target}: ${rows.length === 0 ? "not checked" : "checked more than once"}`)
    else if (rows[0].status !== "verified") gaps.push(`${target}: ${rows[0].status}`)
  }
  return gaps
}
