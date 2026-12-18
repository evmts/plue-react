import { parse } from "yaml"

interface GeneratedStep {
  readonly run?: string
  readonly uses?: string
  readonly with?: { readonly path?: string }
}

/** Read folded commands and block paths as the runner sees them. */
export const ciSteps = (workflow: string): ReadonlyArray<GeneratedStep> =>
  (parse(workflow) as { jobs: { ci: { steps: ReadonlyArray<GeneratedStep> } } }).jobs.ci.steps

export const smthrsRun = (workflow: string): string => {
  const command = ciSteps(workflow).find((step) => step.run?.includes("smthrs ci "))?.run
  if (command === undefined) throw new Error("The generated CI job has no smthrs ci command")
  return command
}
