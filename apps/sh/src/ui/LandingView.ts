import type { Html } from "@effect/ui/html"

const SOURCE_URL = "https://github.com/smithersai/smithers"
export const CI_URL = "https://ci.smithers.sh"
export const PATTERNS_URL = "https://patterns.smithers.sh"
export const FLOWS_GUIDE_URL =
  "https://github.com/smithersai/smithers/blob/main/packages/smithers/flows/docs/guides/change-a-flow-and-keep-the-work.md"

export const LANDING_TITLE = "Smithers 1.0: Durable flows with a build system's cache"
export const LANDING_EYEBROW = "Durable flows with a build system's cache · 1.0"
export const LANDING_THESIS =
  "Edit a durable TypeScript flow and reuse eligible completed steps whose inputs and files did not change. " +
  "Plan before paying, resume after a crash, and prove CI speedups at the Linux kernel boundary."
/** The hosted sandbox preview's import envelope (README: 100 files, 4 MiB in total). */
export const HOSTED_ENVELOPE = "Public GitHub repositories under 100 files and 4 MiB."

const FLOWS_INSTALL = "npm install @smthrs/platform-node@next @smthrs/flows@next effect@4.1.1"
const FLOWS_OUTPUT = [
  "ran       fix/MakePlan",
  "ran       fix/RunTests",
  "result    math.test.mjs passed (spec): plan for #42",
  "2 of 2 steps ran",
]
const FLOWS_NOTE =
  "Copy fix.ts and workspace/math.test.mjs from the guide below. Append WriteReport to see 1 of 3 steps run, or break math.test.mjs to see RunTests fail red."
const CI_COMMAND = "bunx smithers-ci --commits 5"

/** The Smithers box-drawing wordmark, matching @smthrs/ui Wordmark.tsx geometry. */
const WORDMARK: ReadonlyArray<string> = [
  "███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗",
  "██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝",
  "███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗",
  "╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║",
  "███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║",
  "╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝",
]

const INK: Readonly<Record<string, string>> = {
  "█": "M0 0h10v18H0z",
  "═": "M0 5h10v2H0zM0 11h10v2H0z",
  "║": "M2 0h2v18H2zM7 0h2v18H7z",
  "╔": "M2 5h8v2H4v11H2zM7 11h3v2H9v5H7z",
  "╗": "M0 5h9v13H7V7H0zM0 11h4v7H2v-5H0z",
  "╚": "M2 0h2v11h6v2H2zM7 0h2v5h1v2H7z",
  "╝": "M7 0h2v13H0v-2h7zM2 0h2v7H0V5h2z",
}

const renderWordmark = <Msg>(h: Html.H<Msg>) =>
  h.svg
    .class("landing-wordmark")
    .attr("aria-hidden", "true")
    .attr("viewBox", `0 0 ${WORDMARK[0]!.length * 10} ${WORDMARK.length * 18}`)
    .attr("width", "608")
    .attr("height", "104")
    .children(
      WORDMARK.map((line, row) =>
        h.g.key(`row-${row}`).children(
          [...line].flatMap((cell, col) => {
            const d = INK[cell]
            return d
              ? [
                  h.path
                    .key(`c-${row}-${col}`)
                    .attr("d", d)
                    .attr("transform", `translate(${col * 10} ${row * 18})`),
                ]
              : []
          }),
        ),
      ),
    )

const external = <Msg>(h: Html.H<Msg>, cls: string | undefined, href: string, label: string) =>
  h.a.attr("class", cls).attr("href", href).attr("target", "_blank").attr("rel", "noopener noreferrer").children(label)

/** A command line that one click selects whole, so it copies with no script. */
const command = <Msg>(h: Html.H<Msg>, key: string, text: string) =>
  h.code.key(key).class("landing-cmd").children(text)

export const renderLanding = <Msg>(
  h: Html.H<Msg>,
  options: { readonly authenticated: boolean; readonly authMode: "github" | "dev" },
) => {
  const signInHref =
    options.authMode === "github"
      ? "/api/auth/sign-in?return=%2Fapp"
      : "/auth/github?returnTo=%2Fapp"

  return h.div.class("landing").children(
    h.nav.class("landing-top").attr("aria-label", "Site").children(
      h.a.attr("href", "/docs").attr("target", "_self").children("Docs"),
      external(h, undefined, CI_URL, "CI"),
      external(h, undefined, PATTERNS_URL, "Patterns"),
      h.a.attr("href", "/host").children("Host a repo"),
      external(h, undefined, SOURCE_URL, "Source"),
      options.authenticated
        ? null
        : h.a
            .class("landing-signin")
            .attr("href", signInHref)
            .attr("target", "_self")
            .children("Sign in with GitHub"),
    ),
    h.main.class("landing-hero").children(
      h.p.class("landing-eyebrow").children(LANDING_EYEBROW),
      h.h1.class("landing-title").attr("aria-label", "Smithers").children(renderWordmark(h)),
      h.p.class("landing-tagline").children(LANDING_THESIS),
      h.section.class("landing-quickstart").attr("aria-label", "Quickstart").children(
        h.article.class("landing-code").attr("aria-labelledby", "qs-flows").children(
          h.h2.attr("id", "qs-flows").children("Durable flows"),
          h.pre.children(
            command(h, "install", FLOWS_INSTALL),
            command(h, "plan", "node fix.ts --plan"),
            command(h, "run", "node fix.ts"),
            h.samp.class("landing-out").children(FLOWS_OUTPUT.join("\n")),
          ),
          h.p.children(FLOWS_NOTE),
          external(h, "landing-code-link", FLOWS_GUIDE_URL, "Change a flow and keep the work →"),
        ),
        h.article.class("landing-code").attr("aria-labelledby", "qs-ci").children(
          h.h2.attr("id", "qs-ci").children("smithers-ci"),
          h.pre.children(command(h, "ci", CI_COMMAND)),
          h.p.children("Replays your last 5 commits on Linux 5.19+ (smthrs-observe), leaving your repo untouched and reporting slowdowns plainly."),
          external(h, "landing-code-link", CI_URL, "ci.smithers.sh →"),
        ),
      ),
      h.nav.class("landing-actions").attr("aria-label", "Start").children(
        h.a.class("landing-btn landing-btn-solid").attr("href", "/docs").attr("target", "_self").children("Read the docs"),
        external(h, "landing-btn landing-btn-outline", CI_URL, "Smithers CI"),
        external(h, "landing-btn landing-btn-outline", PATTERNS_URL, "Patterns"),
      ),
      h.section.class("landing-hosted").attr("aria-labelledby", "hosted-title").children(
        h.div.class("landing-path-head").children(
          h.h2.attr("id", "hosted-title").children("Hosted Sandbox Preview"),
          options.authenticated ? null : h.span.class("landing-badge").children("Sign in with GitHub"),
        ),
        h.p.children(`Free preview. Optional cloud forks cost about $0.15/hour with build caching. ${HOSTED_ENVELOPE}`),
        h.a.class("landing-btn landing-btn-outline").attr("target", "_self").attr("href", "/cloud").children("Cloud pricing"),
        h.a
          .class("landing-btn landing-btn-outline")
          .attr("href", "/app")
          .children("Open a sandbox"),
      ),
    ),
    h.footer.class("landing-footer").children(external(h, undefined, SOURCE_URL, "GitHub")),
  )
}
