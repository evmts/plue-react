/**
 * Which observed steps are pinned to the CI run they were recorded in.
 *
 * GitHub gives every workflow run another `GITHUB_RUN_ID`. A step that prints
 * the id, or hands it to a program, holds it in its record, and that record
 * answers no other run. When the last records all depended on the run id,
 * periodically probe for reuse instead of building another archive each time.
 * Every miss still runs under the recorder, including the rights check.
 *
 * @since 1.0.0
 */

import * as ObservedReads from "./ObservedReads.ts"

/**
 * The variable whose value no two CI runs share.
 *
 * @category constants
 * @since 1.0.0
 */
export const variable = "GITHUB_RUN_ID"

/**
 * The fewest different runs whose records must hold the id. One record can
 * hold it by chance.
 *
 * @category constants
 * @since 1.0.0
 */
export const minimumRuns = 2

/**
 * Why such a step's result is not stored.
 *
 * @category constants
 * @since 1.0.0
 */
export const reason = `its recent records all depended on ${variable}, so this run was not cached`

/**
 * Whether every stored record of a step is pinned to another run than this
 * one, over at least {@link minimumRuns} runs. False where this run has no id,
 * where any record was made without one or without using it, where one is of
 * this same run, and where one left a program running for the steps after it.
 *
 * @category predicates
 * @since 1.0.0
 */
export const pinned = (
  records: ReadonlyArray<ObservedReads.Record>,
  values: ObservedReads.Variables["values"]
): boolean => {
  const id = values[variable]
  if (!id || records.length < minimumRuns) return false
  const none = ObservedReads.heldAs(undefined)
  const current = ObservedReads.heldAs(id)
  const runs = new Set<string>()
  for (const record of records) {
    const held = record.variables?.find(([name]) => name === variable)?.[1]
    if (
      held === undefined || held === none || held === ObservedReads.heldAs("") || held === current ||
      record.running === true
    ) return false
    runs.add(held)
  }
  return runs.size >= minimumRuns
}

/**
 * Periodically build a complete new record, so a step that stops reading the id can become reusable.
 * A workflow rerun may benefit from a new record for the same id. Always record those attempts.
 *
 * @category predicates
 * @since 1.0.0
 */
export const probe = (values: ObservedReads.Variables["values"]): boolean => {
  const number = Number(values["GITHUB_RUN_NUMBER"])
  return values["GITHUB_RUN_ATTEMPT"] !== "1" || !Number.isSafeInteger(number) || number <= 0 || number % 8 === 0
}
