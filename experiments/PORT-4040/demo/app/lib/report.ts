import { plural, shout } from "./text.ts"

export const summarize = (outcome: string, checks: number): string => {
  if (outcome === "failed") return shout("the tests failed")
  return `${plural(checks, "check")} ${outcome}`
}
