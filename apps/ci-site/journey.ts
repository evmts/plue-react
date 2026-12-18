// Separate from historical browser events. Never join with the invitation inbox.
export const steps = [
  "interest", "copy", "local_start", "local_success", "local_blocked",
  "waitlist_click", "waitlist_submit", "waitlist_receipt"
] as const
export type Step = typeof steps[number]
export type Totals = Record<Step, number> & {
  copiedAndStarted: number
  startedAndSucceeded: number
  startedAndBlocked: number
  successAndReceipt: number
  clickedAndSubmitted: number
  submittedAndReceived: number
}

export function aggregate(day: string, counts: Totals) {
  const answered = counts.startedAndSucceeded + counts.startedAndBlocked
  return {
    day, unit: "consenting tab-day", counts,
    coverage: {
      allVisitors: null,
      reportedResultsPerStart: counts.local_start ? answered / counts.local_start : null,
      resultsWithoutStart: counts.local_success + counts.local_blocked - answered
    },
    missing: {
      interestWithoutCopy: counts.interest - counts.copy,
      copyWithoutStart: counts.copy - counts.copiedAndStarted,
      startWithoutResult: counts.local_start - answered,
      successWithoutReceipt: counts.local_success - counts.successAndReceipt,
      clickWithoutSubmit: counts.waitlist_click - counts.clickedAndSubmitted,
      submitWithoutReceipt: counts.waitlist_submit - counts.submittedAndReceived
    }
  }
}
