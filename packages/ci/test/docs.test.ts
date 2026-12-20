import { spawnSync } from "node:child_process"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { describe, expect, it } from "vitest"
import { Command } from "../src/index.ts"
import { packageDir, read } from "./docFiles.ts"

const docsDir = join(packageDir, "docs")

const pages = (readdirSync(docsDir, { recursive: true, encoding: "utf8" }) as Array<string>)
  .filter((path) => path.endsWith(".md"))
  .map((path) => join("docs", path))
  .sort()

/** The rows of the first table under `## heading`, as trimmed cells. */
const table = (markdown: string, heading: string): ReadonlyArray<ReadonlyArray<string>> => {
  const lines = markdown.split("\n")
  const start = lines.indexOf(`## ${heading}`)
  if (start === -1) throw new Error(`no "## ${heading}" section`)
  const rest = lines.slice(start + 1)
  const first = rest.findIndex((line) => line.startsWith("|"))
  const end = rest.findIndex((line, index) => index > first && !line.startsWith("|"))
  return rest.slice(first, end === -1 ? undefined : end)
    .slice(2)
    .map((line) => line.slice(1, -1).split("|").map((cell) => cell.trim()))
}

const code = (cell: string): string => {
  const match = /^`([^`]*)`$/.exec(cell)
  if (match === null) throw new Error(`expected one code span, got ${cell}`)
  return match[1]!
}

/** `smithers-ci` is the command with no name; `smithers-ci apply` is `apply`. */
const commandName = (cell: string): string => code(cell).replace(/^smithers-ci ?/, "")

const defaultOf = (cell: string): string => cell === "none" ? "" : code(cell)

/** Every line of code, inline or fenced, in a Markdown page. */
const codeOf = (markdown: string): ReadonlyArray<string> => {
  const fenced = [...markdown.matchAll(/^```[^\n]*\n([\s\S]*?)^```$/gm)].flatMap((match) => match[1]!.split("\n"))
  const prose = markdown.replace(/^```[^\n]*\n[\s\S]*?^```$/gm, "")
  const inline = [...prose.matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!)
  return [...fenced, ...inline]
}

/** Each `smithers-ci` invocation in a line of code: its command and its flags. */
const invocations = (line: string): ReadonlyArray<{ command: string; flags: ReadonlyArray<string>; pinned: boolean }> =>
  [...line.matchAll(/smithers-ci(?:@\d+\.\d+\.\d+(?:-[\w.-]+)?)?((?: +[^\s|`]+)*)/g)].map((match) => {
    const words = match[1]!.trim().split(/ +/).filter((word) => word !== "")
    const command = words[0] !== undefined && !words[0].startsWith("-") && !words[0].startsWith("[") ? words[0] : ""
    const flags = words.filter((word) => word.startsWith("--")).map((word) => word.split("=")[0]!)
    return { command, flags, pinned: match[0].startsWith("smithers-ci@") }
  })

/** The commands, flags and exit codes a command reference documents, in contract 7's shape. */
const documented = (reference: string) => ({
  commands: Object.fromEntries(table(reference, "Commands").map(([name, help]) => [commandName(name!), help])),
  flags: Object.fromEntries(
    table(reference, "Flags").map(([flag, on, value, help]) => [
      code(flag!).replace(/^--/, ""),
      { on: on!.split(",").map((cell) => commandName(cell.trim())), default: defaultOf(value!), help }
    ])
  ),
  exitCodes: Object.fromEntries(
    table(reference, "Exit codes").map(([value, name]) => [code(name!), Number(code(value!))])
  ),
  environment: Object.fromEntries(table(reference, "Environment").map(([name, help]) => [code(name!), help]))
})

const contract = {
  commands: Command.commands,
  flags: Command.flags,
  exitCodes: Command.exitCodes,
  environment: Command.environment
}

describe("quickstart report", () => {
  const guide = read("docs/getting-started/quickstart.md")
  const example = /node --input-type=commonjs -e '([\s\S]+?)' < "\$report"/.exec(guide)![1]!
  const run = (input: string) =>
    spawnSync(process.execPath, ["--input-type=commonjs", "-e", example], { input, encoding: "utf8" })
  const baseline = { ok: true, counts: { hit: 0, ran: 4, failed: 0, skipped: 0 } }
  const normal = { ok: true, counts: { hit: 1, ran: 3, failed: 0, skipped: 0 } }
  // Counts from a ten-commit js-yaml replay with rc.23. Only the run reported jobs.
  const commits = [1, 1, 1, 0, 1, 1, 0, 1, 1, 1].map((hit, i) => ({
    commit: String(i),
    baseline,
    normal: hit ? normal : baseline
  }))
  const report = {
    jobs: { total: 1, replayed: 1 },
    firstRun: { commit: "warmup", baseline, normal },
    mismatches: 0,
    commits
  }

  it("saves each launcher's output privately and counts only the ten measured pairs", () => {
    expect(guide.match(/report=\$\(mktemp \/tmp\/smithers-ci\.XXXXXXXX\) &&\n  .+ --commits 10 --json > "\$report"/g))
      .toHaveLength(3)
    const result = run(JSON.stringify(report))
    expect(result.status).toBe(0)
    expect(result.stdout).not.toContain("INCOMPLETE")
    expect(result.stdout).toContain("measured: 10")
    expect(result.stdout).toContain("baseline { hit: 0, ran: 40, failed: 0, skipped: 0 }")
    expect(result.stdout).toContain("normal { hit: 8, ran: 32, failed: 0, skipped: 0 }")
  })

  it("separates a matching failure from passing pairs and still counts every target", () => {
    const failed = { ok: false, counts: { hit: 0, ran: 3, failed: 1, skipped: 0 } }
    const pair = { ...commits[0], baseline: failed, normal: failed }
    const result = run(JSON.stringify({ ...report, commits: [pair, ...commits.slice(1)] }))
    expect(result.stdout).toContain("bothPassed: 9, bothFailed: 1, split: 0, unknown: 0")
    expect(result.stdout).toContain("baseline { hit: 0, ran: 39, failed: 1, skipped: 0 }")
    expect(result.stdout).toContain("normal { hit: 7, ran: 32, failed: 1, skipped: 0 }")
  })

  it("flags opposite and missing outcomes even when all target counts are present", () => {
    const split = { ...commits[0], normal: { ...normal, ok: false } }
    const unknown = { ...commits[1], baseline: { ...baseline, ok: undefined } }
    const result = run(JSON.stringify({ ...report, commits: [split, unknown, ...commits.slice(2)] }))
    expect(result.stdout).toContain("bothPassed: 8, bothFailed: 0, split: 1, unknown: 1")
    expect(result.stdout).toContain("INCOMPLETE")
  })

  it("keeps missing counts unknown and flags partial results", () => {
    const partial = [{ commit: "0", normal: { counts: { ran: 3, failed: 1, skipped: 2 } } }, ...commits.slice(1)]
    const result = run(JSON.stringify({ ...report, commits: partial, jobs: { total: 2, replayed: 1 } }))
    expect(result.stdout).toContain("INCOMPLETE")
    expect(result.stdout).toContain("normal { hit: 'unknown', ran: 32, failed: 1, skipped: 2 }")
    for (
      const change of [
        { commits: [] },
        { commits: commits.slice(1) },
        { commits: [{ commit: "0", baseline }, ...commits.slice(1)] },
        { jobs: { total: 2, replayed: 1 } },
        { firstRun: null },
        { firstRun: { commit: "0" } },
        { mismatches: 1 },
        { stopped: true }
      ]
    ) {
      expect(run(JSON.stringify({ ...report, ...change })).stdout).toContain("INCOMPLETE")
    }
  })

  it("flags missing totals even on ten otherwise complete pairs", () => {
    const missing = { ...normal, counts: { ...normal.counts, hit: undefined } }
    const result = run(JSON.stringify({ ...report, commits: commits.map((c) => ({ ...c, normal: missing })) }))
    expect(result.stdout).toContain("INCOMPLETE")
    expect(result.stdout).not.toContain("Zero hits")
  })

  it("diagnoses zero normal hits using only recorded reasons from measured commits", () => {
    const withReason = { ...baseline, notReused: [{ reason: "private path" }] }
    const zero = commits.map((c) => ({ ...c, baseline: withReason, normal: baseline }))
    const firstRun = { ...report.firstRun, normal: withReason }
    const unknown = run(JSON.stringify({ ...report, firstRun, commits: zero }))
    expect(unknown.stdout).toContain("Zero hits. No rerun reason recorded. Cause unknown.")
    const explained = run(
      JSON.stringify({ ...report, commits: [{ ...zero[0], normal: withReason }, ...zero.slice(1)] })
    )
    expect(explained.stdout).toContain("Zero hits. Check normal.notReused")
    expect(explained.stdout).not.toContain("private path")
    expect(explained.stdout).not.toContain("INCOMPLETE")
  })

  it("handles failed attempts without printing the input", () => {
    for (const input of ["", "private output", "{}"]) {
      const result = run(input)
      expect(result.status).toBe(1)
      expect(result.stderr.trim()).toBe("No usable report")
    }
  })
})

describe("command reference", () => {
  const reference = read("docs/reference/cli.md")

  it("documents exactly the commands, flags, defaults, exit codes and variables of contract 7", () => {
    expect(documented(reference)).toEqual(contract)
  })

  it("names every flag: in the Flags table, and in the syntax line exactly when it takes no value", () => {
    const names = Object.keys(Command.flags) as ReadonlyArray<keyof typeof Command.flags>
    expect(Object.keys(documented(reference).flags).sort()).toEqual([...names].sort())
    // The line gives one flag with its value as the example, and then every flag that takes none.
    const [example = "", none = ""] = Command.syntax.value.split(". ")
    const namedIn = (sentence: string) => [...sentence.matchAll(/`--([a-z-]+)[ `]/g)].map((match) => match[1])
    expect(namedIn(none).sort()).toEqual(names.filter((name) => Command.flags[name].default === "false").sort())
    for (const name of namedIn(example)) {
      expect(Command.flags[name as keyof typeof Command.flags].default).not.toBe("false")
    }
    expect(namedIn(example)).toHaveLength(1)
    // The page states both rules in the contract's words.
    expect(reference).toContain(Command.syntax.value)
    expect(reference).toContain(Command.syntax.help)
  })

  it("gives each exit code the meaning contract 7 gives it", () => {
    const meanings = Object.fromEntries(
      table(reference, "Exit codes").map(([_value, name, meaning]) => [code(name!), meaning])
    )
    expect(meanings).toEqual(Command.exitCodeHelp)
    expect(meanings["mismatch"]).toContain("flaky")
  })

  it("disagrees with contract 7 when a default, a help text, a command or an exit code drifts", () => {
    const drifts = [
      reference.replace(/(\| `--commits` +\|[^|]+\| +)`20`/, "$1`50`"),
      reference.replace("How many past commits to replay.", "How many commits to replay."),
      reference.replace(/\| `smithers-ci replay` +\|/, "| `smithers-ci rerun` |"),
      reference.replace(/(\| `--json` +\| `smithers-ci`), `smithers-ci inventory`/, "$1"),
      reference.replace(/\| `3` +\| `unsupported`/, "| `4` | `unsupported`"),
      reference.replace(/^\| `--out` .*\n/m, ""),
      reference.replace(/^\| `AI_GATEWAY_API_KEY` .*\n/m, ""),
      reference.replace("The token sent to the shared cache", "A token for the shared cache")
    ]
    for (const drifted of drifts) {
      expect(drifted).not.toBe(reference)
      expect(documented(drifted)).not.toEqual(contract)
    }
  })

  it("refuses a reference with a section or a code span missing", () => {
    expect(() => documented(reference.replace("## Exit codes", "## Exits"))).toThrow("no \"## Exit codes\" section")
    expect(() => documented(reference.replace(/\| `--jobs` +\|/, "| --jobs |"))).toThrow("expected one code span")
  })
})

/** The GitHub anchor of every heading in a Markdown page. */
const anchors = (markdown: string): ReadonlyArray<string> =>
  [...markdown.matchAll(/^#{1,6} (.+)$/gm)].map((match) =>
    match[1]!.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-")
  )

// The executable dispatches these before entering the versioned replay parser.
// A pinned registry example still has to match contract 7.
const executableFlags: Readonly<Record<string, ReadonlyArray<string>>> = {
  compare: ["whatsabi"],
  setup: ["hosted", "check", "help"],
  reproduce: ["json", "help"],
  check: [
    "base",
    "jobs",
    "fast",
    "predict",
    "shadow",
    "stage",
    "remote",
    "workers",
    "no-cache",
    "json",
    "help"
  ],
  predict: [
    "dir",
    "data",
    "out",
    "exclusions-out",
    "corpus",
    "scope",
    "repos",
    "critical-targets",
    "max-fast-repos",
    "max-fast-runs",
    "base",
    "commit",
    "repo-dir",
    "target-index",
    "target-index-dir",
    "targets",
    "baseline",
    "candidate",
    "history-mode",
    "stage",
    "mode",
    "provenance",
    "repo",
    "ecosystem",
    "holdout",
    "seed",
    "json",
    "help"
  ],
  status: ["json"],
  report: ["json"],
  stop: ["json"],
  resume: ["json"],
  worktree: ["from", "out", "dry-run", "help"],
  sandbox: ["local", "workers", "help"],
  mcp: ["help"]
}

/** Validate the replay contract and the extra commands accepted by the executable. */
const surfaceProblems = (page: string, text: string) => {
  const flags: Record<string, { readonly on: ReadonlyArray<string> }> = Command.flags
  const lines = page.endsWith(".html")
    ? [...text.matchAll(/<code>([^<]*)<\/code>/g)].map((match) => match[1]!)
    : codeOf(text)
  const problems: Array<string> = []
  const uses: Array<string> = []
  for (const { command, flags: named, pinned } of lines.flatMap(invocations)) {
    const shown = command === "" ? "smithers-ci" : `smithers-ci ${command}`
    const saved = command === "bench" && named.includes("--background")
    const extra = pinned ? undefined : saved ?
      ["background", "commits", "json"] :
      Object.hasOwn(executableFlags, command)
      ? executableFlags[command]
      : undefined
    const parser = !pinned && command === "bench" ? "replay" : command
    if (!extra && !Object.hasOwn(Command.commands, parser)) problems.push(`${page}: unknown command \`${shown}\``)
    uses.push(command)
    for (const flag of named) {
      if (extra) {
        if (!extra.includes(flag.slice(2))) problems.push(`${page}: \`${shown}\` does not accept \`${flag}\``)
        uses.push(flag)
        continue
      }
      const entry = Object.hasOwn(flags, flag.slice(2)) ? flags[flag.slice(2)] : undefined
      if (entry === undefined) problems.push(`${page}: unknown flag \`${flag}\``)
      else if (!entry.on.includes(parser)) problems.push(`${page}: \`${shown}\` does not accept \`${flag}\``)
      uses.push(flag)
    }
  }
  return { problems, uses }
}

describe("every docs page", () => {
  it("finds the pages", () => {
    expect(pages).toContain("docs/README.md")
    expect(pages).toContain("docs/reference/cli.md")
  })

  const registryCommands =
    /\b(?:bunx|npx(?: --yes)?|pnpm dlx|npm install --no-audit --no-fund --prefix "\$tool") smithers-ci(?![\w-])(?:@([\w-]+(?:\.[\w-]+)*))?/g

  it("uses the same published version for manual registry commands", () => {
    const [example] = read("docs/getting-started/quickstart.md").split("## Run it")[1]!.matchAll(registryCommands)
    const version = example?.[1]
    expect(version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
    for (const page of [...pages, "README.md", "docs/splash/index.html", "scripts/npm-readme.md"]) {
      for (const command of read(page).matchAll(registryCommands)) {
        expect(command[1], `${page}: ${command[0]}`).toBe(version)
      }
    }
  })

  it("helps users recover when npm resolves the bootstrap package without a CLI", () => {
    const guide = "docs/getting-started/quickstart.md"
    for (const page of [guide, "docs/README.md", "docs/reference/cli.md", "README.md", "scripts/npm-readme.md"]) {
      const intro = read(page).slice(0, 1800)
      expect(intro, page).toContain("Keep the version pin")
      expect(intro, page).toContain("no executable")
      expect(intro, page).toContain("`latest`")
    }
    const quickstart = read(guide)
    expect(quickstart).toContain("could not determine executable to run")
    expect(quickstart).toContain("[run the pinned inventory command](#run-it)")
    expect(quickstart).toMatch(/npx --yes smithers-ci@\S+ inventory/)
    expect(quickstart).toMatch(/pnpm dlx smithers-ci@\S+ inventory/)
  })

  it("recognizes unpinned registry commands in quoted HTML and JavaScript", () => {
    const examples = "<button data-command=\"bunx smithers-ci\">Copy</button> { cmd: \"npx smithers-ci\", }"
    const matches = [...examples.matchAll(registryCommands)]
    expect(matches.map(([command, version]) => [command, version])).toEqual([
      ["bunx smithers-ci", undefined],
      ["npx smithers-ci", undefined]
    ])
  })

  it("shows ten measured commits and a separate warmup in both package introductions", () => {
    for (const page of ["README.md", "scripts/npm-readme.md"]) {
      const intro = read(page).split("## ")[0]!
      expect(intro, page).toMatch(/^bunx smithers-ci@\S+ --commits 10$/m)
      expect(intro, page).toContain("11 first-parent commits")
      expect(intro, page).toContain("warmup")
      expect(read(page), page).toMatch(/npx smithers-ci@\S+ --commits 10`/)
    }
  })

  it("checks every launcher in the copied prompt before setup and replay", () => {
    const prompt = read("docs/getting-started/quickstart.md").match(/^> (Benchmark .+)$/m)![1]!
    for (const copy of [prompt, read("scripts/site/onboarding-prompt.md")]) {
      expect(copy).toContain(": \"${tool:?missing tool directory}\" \"${preview:?missing preview}\"")
      expect(copy).toContain(
        "If your agent starts a new shell, restore the recorded values before continuing. Never resolve the tag again."
      )
      expect(copy).toContain("Use the actual Node binary ahead of version-manager shims.")
      expect(copy).toContain("node -p 'process.execPath'")
      expect(copy).toMatch(/corepack enable.*private tools directory.*Keep the original enable step in both modes/)
      expect(copy).toContain("Avoid a global shim downloading another version during every step.")
      expect(copy.match(/smithers-ci@next/g)).toHaveLength(1)
      expect(copy).toContain("npm view \"smithers-ci@$preview\" engines.node")
      expect(copy).toContain("npm install --no-audit --no-fund --prefix \"$tool\" \"smithers-ci@$preview\"")
      expect(copy).toContain("\"$launcher\" \"$cli\" inventory --json")
      expect(copy).toContain("\"$launcher\" \"$cli\" --commits 10 --json")
      expect(copy).not.toMatch(/smithers-ci@\d|Node(?:\.js)? \d/)
      expect(copy.slice(0, copy.indexOf("npm view"))).toMatch(/stop before cloning, setup,? or execution/)
    }
    expect(read("docs/README.md")).toContain(prompt)
    expect(read("docs/getting-started/quickstart.md").match(/pnpm dlx smithers-ci@/g)).toHaveLength(2)
  })

  it("checks executable examples separately from pinned replay commands", () => {
    const problems = (line: string) => surfaceProblems("guide.md", "`smithers-ci" + line + "`").problems
    expect(problems(" check --base HEAD --jobs 4 --fast --remote workers --workers 8 --no-cache --json")).toEqual([])
    expect(problems(" bench --commits 3 --background --json")).toEqual([])
    expect(problems(" bench --mode both")).toEqual([])
    expect(problems(" resume ID --json")).toEqual([])
    expect(problems(" compare --whatsabi")).toEqual([])
    expect(problems(" compare --fast")).toHaveLength(1)
    expect(problems(" check --commits 3")).toHaveLength(1)
    expect(problems(" bench --background --mode both")).toHaveLength(1)
    expect(problems(" stop ID --fast")).toHaveLength(1)
    expect(problems("@1.0.0-rc.23 check --fast")).toHaveLength(2)
  })

  it("uses commands and flags accepted by the corresponding parser", () => {
    const found = [...pages, "docs/splash/index.html"].map((page) => surfaceProblems(page, read(page)))
    expect(found.flatMap((result) => result.problems)).toEqual([])
    const uses = found.flatMap((result) => result.uses)
    expect(uses).toEqual(expect.arrayContaining(["", "apply", "inventory", "replay", "--commits", "--mode", "--json"]))
  })

  it("reports a command, a flag, or a flag on a command that contract 7 does not have", () => {
    const page =
      "Run `smithers-ci rerun`.\n\n```sh\nbunx smithers-ci --shard 1\nbunx smithers-ci inventory --mode fast\n```\n"
    expect(surfaceProblems("page.md", page).problems).toEqual([
      "page.md: unknown flag `--shard`",
      "page.md: `smithers-ci inventory` does not accept `--mode`",
      "page.md: unknown command `smithers-ci rerun`"
    ])
    const html =
      "<p><code>bunx smithers-ci@1.0.0-rc.23 apply --json</code> and <code>smithers-ci --cache=URL</code></p>"
    expect(surfaceProblems("page.html", html)).toEqual({
      problems: ["page.html: `smithers-ci apply` does not accept `--json`"],
      uses: ["apply", "--json", "", "--cache"]
    })
  })

  it("links only to files that exist", () => {
    for (const page of pages) {
      const text = read(page)
      for (const match of text.matchAll(/\]\(([^)\s#]+)(?:#([^)]*))?\)/g)) {
        const target = match[1]!
        if (/^[a-z]+:/.test(target)) continue
        const path = join(dirname(join(packageDir, page)), target)
        const member = relative(packageDir, path)
        expect(["README.md", ...pages], `${page} links outside the package to ${target}`).toContain(member)
        expect(existsSync(path), `${page} links ${target} (${relative(packageDir, path)})`).toBe(true)
        const anchor = match[2]
        if (anchor !== undefined) {
          expect(anchors(readFileSync(path, "utf8")), `${page} links ${match[0]}`).toContain(anchor)
        }
      }
    }
  })

  it("is linked from the docs index", () => {
    const index = read("docs/README.md")
    for (const page of pages.filter((path) => path !== "docs/README.md")) {
      expect(index, page).toContain(`](${relative("docs", page)})`)
    }
  })
})

describe("fast mode's page", () => {
  it("names the two settings the program runs with", async () => {
    const { defaultSettings } = await import("../src/contract/Selection.vibe")
    expect(read("docs/fast-mode.md")).toContain(
      `runs with a score cutoff of ${defaultSettings.scoreCutoff} and a count cutoff of ${defaultSettings.countCutoff}.`
    )
  })
})
