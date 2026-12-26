import { MAX_FILES } from "./limits.ts"
import { clip } from "./text.ts"

const RULES = ["Change as little as possible.", "Keep every test."]

export const planPrompt = (issue: string): string =>
  [`Fix ${clip(issue)}.`, ...RULES, `Touch at most ${MAX_FILES} files.`].join(" ")

export const urgentNote = (issue: string): string => `Page the owner about ${issue}.`
