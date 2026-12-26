/**
 * Plans built the way `smthrs flow plan` builds them: a real `Flow` value,
 * walked by the shipped `Graph.build` and keyed by the shipped `Plan.compile`.
 *
 * The flow is a coding sweep. Each issue is researched, fixed, tested and
 * reviewed, and one step lands them all, so a plan has five nodes an issue
 * and four around them. The prompts are synthetic; ids, schemas, keys and
 * node shapes are what the shipped builder emits.
 */
import { Action, Flow, Graph } from "@smthrs/flow"
import * as Node from "@smthrs/plan/Node"
import * as Plan from "@smthrs/plan/Plan"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"

export interface SweepOptions {
  readonly issues: number
  /** Appended to one issue's fix prompt. */
  readonly editFix?: ReadonlyMap<number, string>
  /** Appended to the shared research brief every issue starts from. */
  readonly brief?: string
  /** Changes every step's prompt, as a model or policy bump does. */
  readonly everyPrompt?: string
  /** Wraps the sweep in one more step, which renames every node below it. */
  readonly announce?: boolean
  /** Changes a scheduling field no step key folds. */
  readonly priority?: number
  /** Leaves continuations without a lasting identity, as an author who skips `Node.capture` does. */
  readonly uncaptured?: boolean
}

const prompt = (role: string, extra = "") =>
  `You are the ${role} on this repository. Work only inside the issue's scope, run the checks that cover the ` +
  `files you touch, and report exactly what you changed and what you could not verify.${extra}`

const agent = <const Fields extends Schema.Struct.Fields>(tag: string, payload: Fields) =>
  Action.make(tag, { payload, success: Schema.String })

const Brief = agent("sweep/Brief", { prompt: Schema.String })
const Research = agent("sweep/Research", { brief: Schema.String, issue: Schema.String, prompt: Schema.String })
const Fix = agent("sweep/Fix", { notes: Schema.String, issue: Schema.String, prompt: Schema.String })
const Review = agent("sweep/Review", { change: Schema.String, issue: Schema.String, prompt: Schema.String })
const Land = agent("sweep/Land", { prompt: Schema.String })
const Announce = agent("sweep/Announce", { prompt: Schema.String })

const issueName = (index: number) => `ISSUE-${String(index).padStart(5, "0")}`

interface IssueText {
  readonly issue: string
  readonly research: string
  readonly fix: string
  readonly review: string
}

/**
 * One issue's three agent steps.
 *
 * `Node.capture` gives each continuation an identity made of its source and
 * the values it holds. Without it the shipped builder uses an identity that
 * lasts one process, and every re-plan re-keys every continuation; the
 * `uncaptured` option keeps that case for the adverse runs.
 */
const issueSteps = (brief: Parameters<typeof Research.call>[0]["brief"], text: IssueText, uncaptured: boolean) => {
  const research = Research.call({ brief, issue: text.issue, prompt: text.research })
  if (uncaptured) {
    return research.pipe(
      Node.bindPlanned((notes) => Fix.call({ notes, issue: text.issue, prompt: text.fix })),
      Node.bindPlanned((change) => Review.call({ change, issue: text.issue, prompt: text.review }))
    )
  }
  return research.pipe(
    Node.bindPlanned(
      Node.capture({ issue: text.issue, prompt: text.fix }, function(this: { issue: string; prompt: string }, notes) {
        return Fix.call({ notes, issue: this.issue, prompt: this.prompt })
      })
    ),
    Node.bindPlanned(
      Node.capture({ issue: text.issue, prompt: text.review }, function(this: { issue: string; prompt: string }, change) {
        return Review.call({ change, issue: this.issue, prompt: this.prompt })
      })
    )
  )
}

export const sweep = (options: SweepOptions) => {
  const extra = options.everyPrompt ?? ""
  const uncaptured = options.uncaptured === true
  const issues = Array.from({ length: options.issues }, (_, index): IssueText => ({
    issue: issueName(index),
    research: prompt("researcher", extra),
    fix: prompt("engineer", extra + (options.editFix?.get(index) ?? "")),
    review: prompt("reviewer", extra)
  }))
  return Flow.make("coding/Sweep", {
    payload: { target: Schema.String },
    success: Schema.Unknown,
    body: () => {
      const work = Brief.call({ prompt: prompt("planner", extra + (options.brief ?? "")) }).pipe(
        Node.bindPlanned((brief) =>
          Node.all(Object.fromEntries(issues.map((text) => [text.issue, issueSteps(brief, text, uncaptured)])))
        ),
        Node.andThen(Land.call({ prompt: prompt("release engineer", extra) }))
      )
      return options.announce === true
        ? work.pipe(Node.andThen(Announce.call({ prompt: prompt("announcer", extra) })))
        : work
    }
  })
}

export const drafts = (options: SweepOptions): ReadonlyArray<Plan.NodeDraft> => {
  const built = Graph.drafts(Graph.build(sweep(options), { target: "main" }))
  return options.priority === undefined
    ? built
    : built.map((draft, index) => index === 0 ? { ...draft, priority: options.priority } : draft)
}

export const compileDrafts = (planId: string, nodes: ReadonlyArray<Plan.NodeDraft>) =>
  Plan.compile({ planId, flow: "coding/Sweep", nodes })

export const compile = (planId: string, options: SweepOptions) =>
  Effect.suspend(() => compileDrafts(planId, drafts(options)))

/** What a reviewer meets, from the smallest change to the largest. Each is compared with `base`. */
export const revisions = (issues: number) => {
  const middle = issues >> 1
  return {
    again: { issues },
    leaf: { issues, editFix: new Map([[middle, " Prefer the smallest fix that holds."]]) },
    inserted: { issues, announce: true },
    priority: { issues, priority: 5 },
    root: { issues, brief: " Rank the issues by age first." },
    everything: { issues, everyPrompt: " Follow the new review policy." }
  } satisfies Record<string, SweepOptions>
}

export type Revision = keyof ReturnType<typeof revisions>

export const spread = (samples: ReadonlyArray<number>) => {
  const sorted = [...samples].sort((left, right) => left - right)
  const round = (value: number) => Math.round(value * 100) / 100
  return {
    median: round((sorted[(sorted.length - 1) >> 1]! + sorted[sorted.length >> 1]!) / 2),
    min: round(sorted[0]!),
    max: round(sorted.at(-1)!),
    n: sorted.length
  }
}
