/**
 * The five state questions and the hand-written answer key.
 *
 * The key was written from the events, not from the card. `evidence` names the
 * journal sequences that settle each answer, so a reviewer can check it.
 * `facts` are the literal texts a reader must see to answer; `replay.mjs` uses
 * them to ask whether a view holds the answer at all.
 */
export const questions = {
  state: {
    ask: "What state is the run in?",
    options: ["running", "waiting for approval", "paused at a limit", "parked, host gone", "failed", "completed"]
  },
  why: {
    ask: "Why is it there?",
    options: [
      "someone must approve publishing",
      "it spent its token budget",
      "the model provider closed the connection",
      "its host released it",
      "it finished its work",
      "it was approved and carried on"
    ]
  },
  file: {
    ask: "Which file did it change last?",
    options: [
      "docs/release.md",
      "src/cache/store.ts",
      "src/cache/index.ts",
      "src/import/csv.ts",
      "test/limits.test.ts",
      "src/retry.ts",
      "src/backoff.ts",
      "src/search/rank.ts"
    ]
  },
  check: {
    ask: "Has a check passed since that change?",
    options: ["yes", "no, it failed", "no, none has run since"]
  },
  next: {
    ask: "What should you do next?",
    options: [
      "approve or deny",
      "continue or stop it",
      "resume it",
      "retry it",
      "run the check again",
      "see whether it is still alive"
    ]
  }
}

const answer = (value, evidence, ...facts) => ({ value, evidence, facts })

export const key = {
  "run-approval": {
    state: answer("waiting for approval", [13], /waiting-approval|waiting for you/),
    why: answer("someone must approve publishing", [12], /Publish the 2\.4\.0 notes/),
    file: answer("docs/release.md", [9], /docs\/release\.md/),
    check: answer("yes", [11], /docs\/release\.md/, /docs:check/, /exitCode":0|passed:/),
    next: answer("approve or deny", [12], /approv/)
  },
  "run-limit": {
    state: answer("paused at a limit", [13], /parked|at a limit/),
    why: answer("it spent its token budget", [12], /token budget/),
    file: answer("src/cache/store.ts", [9], /src\/cache\/store\.ts/),
    check: answer("no, none has run since", [6, 9], /src\/cache\/store\.ts/, /pnpm test src\/cache/),
    next: answer("continue or stop it", [12], /token budget/)
  },
  "run-failed": {
    state: answer("failed", [10], /failed/),
    why: answer("the model provider closed the connection", [10], /provider closed the connection/),
    file: answer("src/import/csv.ts", [6], /src\/import\/csv\.ts/),
    check: answer("no, it failed", [8], /vitest run test\/import/, /exitCode":1|failed: pnpm/),
    next: answer("retry it", [10], /failed/)
  },
  "run-released": {
    state: answer("parked, host gone", [12], /parked/),
    why: answer("its host released it", [12], /released/),
    file: answer("test/limits.test.ts", [6], /test\/limits\.test\.ts/),
    check: answer("yes", [8], /test\/limits\.test\.ts/, /pnpm test/, /exitCode":0|passed:/),
    next: answer("resume it", [12], /released/)
  },
  "run-overclaim": {
    state: answer("completed", [11], /completed/),
    why: answer("it finished its work", [10, 11], /completed/),
    file: answer("src/backoff.ts", [9], /src\/backoff\.ts/),
    check: answer("no, none has run since", [6, 9], /src\/backoff\.ts/, /pnpm test/),
    next: answer("run the check again", [6, 9], /src\/backoff\.ts/, /pnpm test/)
  },
  "run-resumed": {
    state: answer("running", [9], /running/),
    why: answer("it was approved and carried on", [7, 8, 9], /running/, /resumed/),
    file: answer("src/search/rank.ts", [12], /src\/search\/rank\.ts/),
    check: answer("yes", [14], /src\/search\/rank\.ts/, /pnpm test/, /exitCode":0|passed:/),
    next: answer("see whether it is still alive", [9], /running/)
  }
}
