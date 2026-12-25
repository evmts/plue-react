import { existsSync, readFileSync } from "node:fs"
import ts from "typescript"
import { describe, expect, it } from "vitest"
import manifest from "../../package.json" with { type: "json" }
import { FailureCode } from "../../src/contract.ts"
import { copy, DOCS_URL } from "../../src/copy.ts"
import { DEMO_LIMITS, LOCAL_LIMITS } from "../../src/limits.ts"
import { BANNED, objections } from "./phrases.ts"

type Tree = { readonly [key: string]: string | Tree }

const flatten = (tree: Tree, path = ""): ReadonlyArray<readonly [path: string, text: string]> =>
  Object.entries(tree).flatMap(([key, value]) =>
    typeof value === "string" ? [[path + key, value] as const] : flatten(value, `${path}${key}.`)
  )

/** Every string but the shell command, which is not prose. */
const strings = flatten(copy).filter(([path]) => path !== "connect.command")
const failures = Object.entries(copy.failures)

describe("failures", () => {
  it("has one message for each failure code and no other", () => {
    expect(Object.keys(copy.failures).sort()).toEqual([...FailureCode.literals].sort())
  })

  it("tells each failure apart", () => {
    expect(new Set(Object.values(copy.failures)).size).toBe(FailureCode.literals.length)
  })

  it.each(failures)("%s is sentences: what happened, then at most one next action", (_, message) => {
    expect(message).toMatch(/^[A-Z][^.]+\.( [A-Z][^.]+\.)?$/)
  })

  it.each([
    ["limit_time", /time limit/],
    ["limit_steps", /step limit/],
    ["limit_output", /output limit/],
    ["limit_input", /message is over .+ Shorten it/],
    ["unavailable", /demo can't run\. Reload/],
    ["bridge_unreachable", /can't reach the bridge\. Start it, allow access/],
    ["bridge_refused", /refused this page\. .*newest code/],
    ["bridge_lost", /connection to your agent closed\. .*bridge is running/],
    ["agent_failed", /agent stopped with an error\. For your own agent/],
    ["protocol", /can't read\. .*ACP/]
  ] satisfies ReadonlyArray<[FailureCode, RegExp]>)("%s names its own cause", (code, cause) => {
    expect(copy.failures[code]).toMatch(cause)
  })
})

describe("the demo", () => {
  it("discloses the scripted model in the label itself, not only beside it", () => {
    expect(copy.demo.label).toMatch(/^Demo\b.*\bscripted model$/)
    expect(copy.page.description).toMatch(/scripted model/)
  })

  it("says where the run stays, and says it of the demo alone", () => {
    expect(copy.demo.note).toBe("The run stays in this tab.")
    expect(strings.filter(([, text]) => /\b(stays|leaves)\b/i.test(text)).map(([path]) => path)).toEqual(["demo.note"])
  })
})

describe("a connected agent", () => {
  it("gets advice said as its own where the demo can fail the same way", () => {
    for (const code of ["agent_failed", "protocol"] as const) expect(copy.failures[code]).toMatch(/\. (For your|Your) own agent\b/)
  })

  it("runs on the visitor's machine, on a model the page doesn't supply", () => {
    expect(copy.local.note).toMatch(/^Runs on your machine\b.*\bits own model\b/)
  })

  it("starts with a command this package has", () => {
    expect(copy.connect.command).toContain(`--filter ${manifest.name} `)
    const script = /--filter \S+ (\S+)/.exec(copy.connect.command)?.[1]
    expect(Object.keys(manifest.scripts)).toContain(script)
  })
})

describe("limits", () => {
  const source = readFileSync(new URL("../../src/copy.ts", import.meta.url), "utf8")

  /** The text of every literal in copy.ts, template parts included. */
  const literals: Array<string> = []
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) literals.push(node.text)
    ts.forEachChild(node, visit)
  }
  visit(ts.createSourceFile("copy.ts", source, ts.ScriptTarget.Latest))

  it("are never retyped: no literal in copy.ts holds a number", () => {
    expect(literals.length).toBeGreaterThan(strings.length)
    expect(literals.filter((text) => /\d|\b(two|three|four|five|six|seven|eight|nine|ten|thirty|sixty|hundred|thousand)\b/i.test(text))).toEqual([])
  })

  it("names the message limit of the runner that takes typed messages", () => {
    const shown = Number(/over (\d+) KB/.exec(copy.failures.limit_input)?.[1])
    expect(shown).toBeGreaterThan(0)
    expect(shown * 1024).toBeLessThanOrEqual(LOCAL_LIMITS.inputBytes)
    expect((shown + 1) * 1024).toBeGreaterThan(LOCAL_LIMITS.inputBytes)
  })

  it("gives no number that differs between the demo and a connected agent", () => {
    expect(DEMO_LIMITS).not.toEqual(LOCAL_LIMITS)
    for (const code of ["limit_time", "limit_steps", "limit_output"] as const) expect(copy.failures[code]).not.toMatch(/\d/)
  })
})

describe("wording", () => {
  it.each(strings)("%s claims nothing unproven", (_, text) => {
    expect(objections(text)).toEqual([])
  })

  it("catches what it bans", () => {
    const offending = [
      "The best agent.",
      "A state-of-the-art agent.",
      "Run it effortlessly.",
      "It just works.",
      "Faster than a server.",
      "Trusted by developers.",
      "More examples soon.",
      "Runs securely.",
      "Ask the AI.",
      "Smithers Playground",
      "Start a thread.",
      "Error: bridge_lost"
    ]
    expect(offending.map((text) => objections(text)[0])).toEqual(BANNED.map(({ why }) => why))
  })

  it("links to the documentation this repository holds", () => {
    const path = DOCS_URL.replace("https://github.com/smithersai/smithers/tree/main/", "")
    expect(existsSync(new URL(`../../../../${path}/README.md`, import.meta.url))).toBe(true)
  })
})

/** Characters in `px` of 16px text. In the page's own font, sentences here measure 7.4 to 8.1px a character. */
const characters = (px: number) => Math.floor(px / 8)

/** A 320px page less its 16px gutters, and the narrowest box a sentence gets: a failure inside the dialog. */
const PAGE = characters(320 - 2 * 16)
const ALERT = characters(200)

describe("length at 320px", () => {
  const within = (ceiling: number, ...paths: ReadonlyArray<string>) =>
    strings.filter(([path]) => paths.some((prefix) => path === prefix || path.startsWith(`${prefix}.`)))
      .map(([path, text]) => [path, text, ceiling] as const)

  const ceilings = [
    // The title is set at about twice the size, and buttons sit side by side.
    ...within(PAGE / 2, "title", "actions", "states", "run"),
    // Beside something else on one line.
    ...within(ALERT, "pairing", "demo.label", "demo.example", "local.label", "local.message"),
    ...within(PAGE * 2, "lead", "demo.note", "local.note", "connect"),
    ...within(ALERT * 4, "failures", "page")
  ]

  it("covers every string", () => {
    expect(ceilings.map(([path]) => path).sort()).toEqual(strings.map(([path]) => path).sort())
  })

  it.each(ceilings)("%s fits: %s", (_, text, ceiling) => {
    expect(text).toBe(text.trim())
    expect(text.length).toBeGreaterThan(0)
    expect(text.length).toBeLessThanOrEqual(ceiling)
    // No word is wider than the title's line, so nothing pushes the page sideways.
    for (const word of text.split(/\s/)) expect(word.length).toBeLessThanOrEqual(PAGE / 2)
  })
})
