/**
 * Targets for the review seeded-bug suite.
 *
 * Two test targets, because the suite has two halves that fail for different
 * reasons. `test` is the corpus-integrity and scoring-math suite, pure and
 * fast, plus the fixed-suite adapter's test, which reviews one clean control
 * twice. `suite` runs the real review flow over all
 * sixteen fixtures and gates the result on `baseline.json`; it is offline
 * because its reviewing seat is `deterministicReviewer.ts` rather than a model,
 * so it spends nothing and answers the same way twice. Both run from this
 * directory, which is a workspace member (`@smthrs/eval-review-seeded-bugs`),
 * so `bun` and `tsc` read the toolchain the manifest pins.
 *
 * There is no `lint` or `fmt` target. `corpus/` is the eval's input: thirty
 * base/head source files whose exact text — and therefore whose exact line
 * numbers — is what the reviewer anchors findings to and what `score.ts`
 * matches them against. A formatter would rewrite the corpus and silently move
 * the thing being measured.
 *
 * @since 1.0.0
 */
import { WorkspaceSources } from "@smthrs/repo-targets"
import { Smithers } from "@smthrs/targets"

const cwd = ".smithers/flows/review/seeded-bugs"
/**
 * The sources of every workspace package this one's manifest reaches, one
 * file group each. Its suites and type-check load them, so a confined run is
 * shown them and its key covers them.
 */
const workspaceSources = WorkspaceSources({ cwd })
const reads = Object.values(workspaceSources)

/** The suite's own sources, the corpus it reads, and the baseline it gates on. */
const sources = [
  Smithers.glob("//.smithers/flows/review/seeded-bugs/*.ts"),
  Smithers.glob("//.smithers/flows/review/seeded-bugs/corpus/**/*"),
  Smithers.file("//.smithers/flows/review/seeded-bugs/baseline.json")
]

/**
 * Runs every fixture through the real review flow and gates on the baseline.
 *
 * A red run means the pipeline moved: diff ingestion, per-file fan-out,
 * scoping, anchoring, de-duplication, or the scorer's matching. The model's own
 * score is what `run.ts --live` measures, and it is never a gate.
 *
 * @since 1.0.0
 * @category test
 */
const suite = Smithers.NodeTest({
  runtime: Smithers.Runtime.Bun({ version: ">=1.4.0" }),
  runner: Smithers.entrypoint(Smithers.file("//.smithers/flows/review/seeded-bugs/run.ts")),
  srcs: sources,
  cwd
})

/**
 * The corpus-integrity and scoring-math suite, and the fixed-suite adapter's
 * test: one clean control reviewed by a refusing seat, which must fail the
 * case rather than score it, and by the deterministic reviewer.
 *
 * @since 1.0.0
 * @category test
 */
const test = Smithers.NodeTest({
  runtime: Smithers.Runtime.Bun({ version: ">=1.4.0" }),
  runner: Smithers.testSuite([
    "score.test.ts",
    "deterministicReviewer.test.ts",
    "fixtureRepo.test.ts",
    "review-seeded-bugs.eval.test.ts",
    "security-completion-score.test.ts",
    "security-completion-cli.test.ts",
    "security-reproduction.test.ts"
  ]),
  srcs: sources,
  cwd
}).provide(...reads)

/**
 * Checks the suite's own sources, including its `bun:test` files, against
 * its tsconfig.
 *
 * @since 1.0.0
 * @category build
 */
const check = Smithers.Typecheck({
  // tsconfig.json extends the root base.
  srcs: [...sources, Smithers.file("//tsconfig.base.json")],
  tsconfig: Smithers.file("tsconfig.json"),
  buildMode: false,
  incremental: false,
  cwd
}).provide(...reads)

/**
 * Security review of the suite's harness and corpus: `security` reviews the
 * diff against origin/main, `securityAudit` reviews every included file.
 *
 * @since 1.0.0
 * @category security
 */
const securityReview = Smithers.SecurityReview({
  cwd,
  include: ["*.ts", "corpus/**", "baseline.json", ".gitignore"],
  checks: [
    {
      id: "fixture-git-isolation",
      title: "Materializing a fixture never lets corpus content configure or run git",
      threat: "A contributor who adds a corpus fixture runs arbitrary commands on the maintainer's or CI machine when run.ts materializes it.",
      lookFor: [
        "fixtureRepo.ts copyDirectoryContents copying a base/ or head/ entry named .git, .gitattributes, or .gitmodules, in any letter case, into the fixture repository after git init.",
        "fixtureRepo.ts clearWorktree skipping .git while head/ is copied over it, so a head/.git/config (core.fsmonitor, core.hooksPath, filter drivers) is honored by later git calls in the review flow.",
        "A corpus .gitattributes naming a filter, diff, or merge driver that git add or the review flow's git diff would honor."
      ],
      paths: ["fixtureRepo.ts", "corpus/**"]
    },
    {
      id: "fixture-symlink-escape",
      title: "Fixture trees cannot pull files from outside the corpus into a review prompt",
      threat: "A corpus fixture with a symlink makes the review flow read a maintainer's host file (SSH key, .env) and send it to a live model or write it into .report/.",
      lookFor: [
        "cpSync in fixtureRepo.ts copyDirectoryContents preserving or dereferencing a symlink under corpus/*/base or corpus/*/head, or materializeFixture following a fixture, base/, or head/ directory that is itself a symlink.",
        "A committed symlink or absolute-path entry anywhere under corpus/."
      ],
      paths: ["fixtureRepo.ts", "corpus/**"]
    },
    {
      id: "scripted-cell-injection",
      title: "The scripted seat emits only a JSON literal inside ctx.done, whatever the diff contains",
      threat: "Diff text echoed back through existingCode breaks out of the cell fence or the ctx.done call and executes as agent cell code in the review flow.",
      lookFor: [
        "scriptedModel building the cell from anything other than JSON.stringify of the answer value.",
        "existingCode or content in reviewDiff carrying a ``` sequence from the diff that terminates the cell fence early.",
        "readPrompt trusting a 'Current file path:' line that diff content, not the prompt template, supplies."
      ],
      paths: ["scriptedSeats.ts", "deterministicReviewer.ts"]
    },
    {
      id: "live-report-leak",
      title: "--live reports hold scores and findings only, never credentials or prompts with secrets",
      threat: "A maintainer running --live writes provider keys or resolved seat routes into .report/ and later commits or shares them.",
      lookFor: [
        "report.json serializing seat, route, header, or environment values from resolveReviewSeats.",
        ".report/ missing from .gitignore.",
        "An error path in main that prints a resolved provider credential or request header."
      ],
      paths: ["run.ts", ".gitignore"]
    },
    {
      id: "live-cell-authority",
      title: "Under --live, a model steered by corpus text can only answer, never act on the host",
      threat: "A fixture whose diff carries prompt-injection text makes a live review seat run a cell that reads the maintainer's files, calls a tool, or dials a non-model host with the maintainer's provider keys.",
      lookFor: [
        "run.ts building the --live layer with anything other than layerMemory over reviewSeatResolver, so the tool-less agentHost (empty registry, calls limit, model-only capabilityEnvelope) is bypassed.",
        "run.ts passing layerMemory an environment other than process.env's seat settings, which widens the model-host capability envelope.",
        "The Review.execute payload in runFixture enabling verification or narration aliases that are not bound by the same host."
      ],
      paths: ["run.ts"]
    },
    {
      id: "gate-integrity",
      title: "The offline gate cannot be satisfied by weakening the baseline or reading labels",
      threat: "A change makes the deterministic reviewer or the baseline gate pass regardless of pipeline regressions, hiding a security-relevant review failure.",
      lookFor: [
        "deterministicReviewer.ts reading label.json or any corpus ground truth.",
        "loadCorpus accepting a label whose fixture field differs from its directory or whose schema is loosened.",
        "drift in baseline.ts ignoring a changed per-fixture record, or run.ts treating an unreadable baseline as a pass."
      ],
      paths: ["deterministicReviewer.ts", "labels.ts", "baseline.ts", "run.ts", "baseline.json"]
    }
  ]
})

const bench = Smithers.NodeBench({
  runtime: Smithers.Runtime.Bun({ version: ">=1.4.0" }),
  entry: Smithers.file("bench/run.ts"),
  srcs: [...sources, Smithers.file("bench/run.ts")],
  cache: true,
  cwd
})

export const Package = Smithers.Package({
  targets: { ...workspaceSources, bench, check, suite, test, ...securityReview }
})
