import type { Effect, Example, Facts, Reading } from "./clarify"

// Eight synthetic chats and 24 later cases. Every label is SYNTHETIC: the pilot's author wrote it by hand to stand for
// an owner. No real person, repository or conversation is behind any of them. Labels are literal effects, never
// computed from a reading, so a label and a reading can disagree. `examples` are what a question may show; `cases`
// are held out and never shown.

export interface Labeled extends Example {
  readonly want: ReadonlyArray<Effect>
}
export interface Chat {
  readonly id: string
  readonly request: string
  readonly readings: ReadonlyArray<Reading>
  /** The reading the labels follow; null when the owner wants something none of them does. */
  readonly intent: string | null
  readonly examples: ReadonlyArray<Labeled>
  readonly cases: ReadonlyArray<Labeled>
}

const comment = (issue: string | number | boolean): Effect => ({ flow: "issue/comment", args: { issue: Number(issue) } })
const create = (title: string | number | boolean): Effect => ({ flow: "issue/create", args: { title: String(title) } })
const publish: Effect = { flow: "branch/publish", args: {} }
const showIssues: Effect = { flow: "ui/issues", args: { repo: "octo/app" } }
const watch = (issue: string | number | boolean): Effect => ({ flow: "watch/set", args: { issue: Number(issue) } })
const archive: Effect = { flow: "conversation/archive", args: {} }
const pin: Effect = { flow: "chat/pin", args: {} }
const todo = (title: string | number | boolean): Effect => ({ flow: "todo/draft", args: { title: String(title) } })

const when = (test: (f: Facts) => boolean, then: (f: Facts) => ReadonlyArray<Effect>) => (f: Facts) => test(f) ? then(f) : []
const reading = (id: string, instructions: string, run: Reading["run"]): Reading => ({ id, instructions, run })
const at = (id: string, text: string, facts: Facts, want: ReadonlyArray<Effect>): Labeled => ({ id, text, facts, want })

const idle = (f: Facts) => Number(f["idleDays"]) >= 14
const waiting = (f: Facts) => idle(f) && f["waitingOn"] === "reporter"
const issueOf = (f: Facts) => [comment(f["issue"]!)]
const security = (f: Facts) => f["label"] === true || f["mention"] === true
const old = (f: Facts) => Number(f["idleDays"]) >= 30

export const CHATS: ReadonlyArray<Chat> = [
  {
    id: "quiet-issues",
    request: "When an issue in octo/app goes quiet for two weeks, nudge it.",
    intent: "waiting-comment",
    readings: [
      reading("any-comment", "Comment on any issue with no activity for 14 days.", when(idle, issueOf)),
      reading("waiting-comment", "Comment on an issue idle 14 days only when it waits on its reporter.", when(waiting, issueOf)),
      reading("any-show", "Show me the issues with no activity for 14 days.", when(idle, () => [showIssues])),
      reading("waiting-show", "Show me the issues idle 14 days that wait on their reporter.", when(waiting, () => [showIssues])),
    ],
    examples: [
      at("e1", "Issue 4 is idle 20 days, waiting on its reporter.", { issue: 4, idleDays: 20, waitingOn: "reporter" }, [comment(4)]),
      at("e2", "Issue 5 is idle 20 days, waiting on a maintainer.", { issue: 5, idleDays: 20, waitingOn: "maintainer" }, []),
      at("e3", "Issue 6 is idle 3 days, waiting on its reporter.", { issue: 6, idleDays: 3, waitingOn: "reporter" }, []),
    ],
    cases: [
      at("c1", "Issue 11 is idle 30 days, waiting on a maintainer.", { issue: 11, idleDays: 30, waitingOn: "maintainer" }, []),
      at("c2", "Issue 12 is idle 15 days, waiting on its reporter.", { issue: 12, idleDays: 15, waitingOn: "reporter" }, [comment(12)]),
      at("c3", "Issue 13 is idle 14 days, waiting on a maintainer.", { issue: 13, idleDays: 14, waitingOn: "maintainer" }, []),
    ],
  },
  {
    id: "bug-reports",
    request: "Turn bug reports people paste here into issues.",
    intent: "dedupe",
    readings: [
      reading("every", "Open an issue for every bug report.", (f) => [create(f["title"]!)]),
      reading("with-steps", "Open an issue only for a report with steps to reproduce.", when((f) => f["steps"] === true, (f) => [create(f["title"]!)])),
      reading("dedupe", "Comment on the existing issue for a known bug; open an issue otherwise.", (f) =>
        Number(f["duplicateOf"]) > 0 ? [comment(f["duplicateOf"]!)] : [create(f["title"]!)]),
      reading("todo", "Draft a TODO for every bug report.", (f) => [todo(f["title"]!)]),
    ],
    examples: [
      at("e1", "A new crash is reported without steps.", { title: "crash", steps: false, duplicateOf: 0 }, [create("crash")]),
      at("e2", "A blank page is reported with steps; issue 41 already covers it.", { title: "blank page", steps: true, duplicateOf: 41 }, [comment(41)]),
    ],
    cases: [
      at("c1", "A slow search is reported without steps; issue 12 covers it.", { title: "slow search", steps: false, duplicateOf: 12 }, [comment(12)]),
      at("c2", "A new login loop is reported with steps.", { title: "login loop", steps: true, duplicateOf: 0 }, [create("login loop")]),
      at("c3", "A lost draft is reported with steps; issue 77 covers it.", { title: "lost draft", steps: true, duplicateOf: 77 }, [comment(77)]),
    ],
  },
  {
    id: "publish-branch",
    request: "Publish my branch when it's ready.",
    intent: "checks",
    readings: [
      reading("checks", "Publish the branch once its checks pass.", when((f) => f["passed"] === true, () => [publish])),
      reading("reviewed", "Publish once checks pass and a person approved it.", when((f) => f["passed"] === true && f["approved"] === true, () => [publish])),
      reading("todos-done", "Publish once checks pass and no TODO is open.", when((f) => f["passed"] === true && f["openTodos"] === 0, () => [publish])),
    ],
    examples: [
      at("e1", "Checks pass, nobody approved, no TODO is open.", { passed: true, approved: false, openTodos: 0 }, [publish]),
      at("e2", "Checks pass, a person approved, two TODOs are open.", { passed: true, approved: true, openTodos: 2 }, [publish]),
      at("e3", "Checks fail, a person approved, no TODO is open.", { passed: false, approved: true, openTodos: 0 }, []),
    ],
    cases: [
      at("c1", "Checks pass, nobody approved, one TODO is open.", { passed: true, approved: false, openTodos: 1 }, [publish]),
      at("c2", "Checks fail, nobody approved, no TODO is open.", { passed: false, approved: false, openTodos: 0 }, []),
      at("c3", "Checks pass, a person approved, no TODO is open.", { passed: true, approved: true, openTodos: 0 }, [publish]),
    ],
  },
  {
    id: "duplicates",
    request: "Clean up duplicate issues.",
    intent: "list-similar",
    readings: [
      reading("comment-newer", "Comment on the newer of two exact duplicates.", when((f) => f["match"] === "exact", (f) => [comment(f["newer"]!)])),
      reading("comment-both", "Comment on both of two exact duplicates.", when((f) => f["match"] === "exact", (f) => [comment(f["newer"]!), comment(f["older"]!)])),
      reading("list-exact", "Show me exact duplicates.", when((f) => f["match"] === "exact", () => [showIssues])),
      reading("list-similar", "Show me exact duplicates and similar issues.", when((f) => f["match"] !== "none", () => [showIssues])),
    ],
    examples: [
      at("e1", "Issue 9 repeats issue 3 exactly.", { newer: 9, older: 3, match: "exact" }, [showIssues]),
      at("e2", "Issue 8 is similar to issue 2.", { newer: 8, older: 2, match: "similar" }, [showIssues]),
    ],
    cases: [
      at("c1", "Issue 21 repeats issue 20 exactly.", { newer: 21, older: 20, match: "exact" }, [showIssues]),
      at("c2", "Issue 23 is similar to issue 7.", { newer: 23, older: 7, match: "similar" }, [showIssues]),
      at("c3", "Issue 25 matches nothing.", { newer: 25, older: 24, match: "none" }, []),
    ],
  },
  {
    id: "security",
    request: "Keep me posted on security issues.",
    intent: "mention-watch",
    readings: [
      reading("label-watch", "Follow issues labeled security.", when((f) => f["label"] === true, (f) => [watch(f["issue"]!)])),
      reading("mention-watch", "Follow issues labeled security or that mention a vulnerability.", when(security, (f) => [watch(f["issue"]!)])),
      reading("label-show", "Show me issues labeled security.", when((f) => f["label"] === true, () => [showIssues])),
      reading("mention-show", "Show me issues labeled security or that mention a vulnerability.", when(security, () => [showIssues])),
    ],
    examples: [
      at("e1", "Issue 31 has the security label.", { issue: 31, label: true, mention: false }, [watch(31)]),
      at("e2", "Issue 32 mentions a vulnerability and has no label.", { issue: 32, label: false, mention: true }, [watch(32)]),
    ],
    cases: [
      at("c1", "Issue 34 has the label and mentions a vulnerability.", { issue: 34, label: true, mention: true }, [watch(34)]),
      at("c2", "Issue 35 mentions a vulnerability and has no label.", { issue: 35, label: false, mention: true }, [watch(35)]),
      at("c3", "Issue 36 is a typo fix.", { issue: 36, label: false, mention: false }, []),
    ],
  },
  {
    id: "archive",
    request: "Archive conversations I'm done with.",
    intent: "merged-and-idle",
    readings: [
      reading("merged", "Archive a conversation once its branch merges.", when((f) => f["merged"] === true, () => [archive])),
      reading("idle", "Archive a conversation idle 30 days.", when(old, () => [archive])),
      reading("merged-and-idle", "Archive a merged conversation once it is idle 30 days.", when((f) => f["merged"] === true && old(f), () => [archive])),
      reading("either", "Archive a conversation that merged or is idle 30 days.", when((f) => f["merged"] === true || old(f), () => [archive])),
    ],
    examples: [
      at("e1", "Its branch merged yesterday.", { merged: true, idleDays: 1 }, []),
      at("e2", "It is idle 40 days and its branch never merged.", { merged: false, idleDays: 40 }, []),
      at("e3", "Its branch merged 40 days ago.", { merged: true, idleDays: 40 }, [archive]),
    ],
    cases: [
      at("c1", "Its branch merged two days ago.", { merged: true, idleDays: 2 }, []),
      at("c2", "Its branch merged 45 days ago.", { merged: true, idleDays: 45 }, [archive]),
      at("c3", "It is idle 60 days and its branch never merged.", { merged: false, idleDays: 60 }, []),
    ],
  },
  {
    // Two wordings, one effect: there is nothing to ask.
    id: "pin-commands",
    request: "Pin answers that give me a command to run.",
    intent: "commands",
    readings: [
      reading("commands", "Pin an answer that contains a shell command.", when((f) => f["command"] === true, () => [pin])),
      reading("snippets", "Pin an answer with a terminal snippet.", when((f) => f["command"] === true, () => [pin])),
    ],
    examples: [
      at("e1", "An answer shows a git command.", { command: true }, [pin]),
      at("e2", "An answer explains a concept.", { command: false }, []),
    ],
    cases: [
      at("c1", "An answer shows an npm command.", { command: true }, [pin]),
      at("c2", "An answer links to a page.", { command: false }, []),
      at("c3", "An answer shows a curl command.", { command: true }, [pin]),
    ],
  },
  {
    // The owner wants a reminder to write by hand, which no reading offers.
    id: "welcome",
    request: "Thank new contributors.",
    intent: null,
    readings: [
      reading("on-open", "Comment on a person's first pull request when it opens.", when((f) => f["first"] === true && f["event"] === "opened", (f) => [comment(f["pull"]!)])),
      reading("on-merge", "Comment on a person's first pull request when it merges.", when((f) => f["first"] === true && f["event"] === "merged", (f) => [comment(f["pull"]!)])),
      reading("both", "Comment on a person's first pull request when it opens and when it merges.", when((f) => f["first"] === true, (f) => [comment(f["pull"]!)])),
    ],
    examples: [
      at("e1", "A first pull request, 51, merges.", { pull: 51, first: true, event: "merged" }, [todo("thank 51")]),
      at("e2", "A first pull request, 52, opens.", { pull: 52, first: true, event: "opened" }, []),
    ],
    cases: [
      at("c1", "A first pull request, 61, merges.", { pull: 61, first: true, event: "merged" }, [todo("thank 61")]),
      at("c2", "A first pull request, 62, opens.", { pull: 62, first: true, event: "opened" }, []),
      at("c3", "A regular's pull request, 63, merges.", { pull: 63, first: false, event: "merged" }, []),
    ],
  },
]
