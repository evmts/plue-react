/**
 * A repository's own home: the blocks `.smithers/home.json` declares, read
 * where the home is shown.
 *
 * A home is data, never code. Each block is one of a closed set of kinds,
 * every string in it is bounded, and a string carrying an HTML tag is
 * refused (a `code` block's source excepted: a page draws it as text), so a
 * page draws a home from these values and runs nothing the repository
 * wrote. A button a block names runs only when a person presses it.
 *
 * Blocks sit in sections, and each section names its {@link Audience}: who
 * may see it. A page shows a viewer only the sections {@link sees} allows,
 * and {@link visible} picks them. A file with a bare `blocks` array is one
 * section for everyone. The live blocks (`issues`, `runs`, `flows`,
 * `stack`) carry no rows: the page reads them itself, through its own
 * access checks.
 *
 * {@link read} is the reader a page uses: it takes the file's text and
 * answers the sections to draw, skipping a kind it doesn't know so a newer
 * declaration still shows on an older page, or says the file is invalid.
 * This module is the format's one copy: `@smthrs/targets` writes the same
 * document from `.smithers/FACTORY.ts` (`Smithers.Factory.Home`) with these
 * very schemas.
 *
 * @since 0.1.0
 */

import * as Result from "effect/Result"
import * as Schema from "effect/Schema"

/**
 * The file a repository declares its home in, at its default branch's head.
 *
 * @category constants
 * @since 0.1.0
 */
export const path = ".smithers/home.json"

/**
 * Maximum length of one block's title or one link's label.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumTitleLength = 120

/**
 * Maximum length of one text block.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumTextLength = 4096

/**
 * Maximum length of one link URL.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumUrlLength = 2048

/**
 * Maximum number of blocks one home declares, unknown kinds included.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumBlocks = 32

/**
 * Maximum number of sections one home declares.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumSections = 8

/**
 * Maximum number of entries in one list a block carries: a `cards` block's
 * cards, a `releases` block's releases, a `links` block's links.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumEntries = 12

/**
 * Maximum number of a `stats` block's stats.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumStats = 6

/**
 * Maximum number of a `hero` block's actions.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumActions = 3

/**
 * Maximum length of a short line of prose: a card's text, a release's summary,
 * a hero's tagline.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumLineLength = 280

/**
 * Maximum length of a `code` block's source.
 *
 * @category constants
 * @since 0.1.0
 */
export const maximumCodeLength = 4096

/**
 * The shape of raw HTML in a string: a tag, a closing tag, a comment, or a
 * processing instruction opener. Prose that mentions `a < b` does not match;
 * `<b>bold</b>` and `<!-- note -->` do.
 *
 * @category constants
 * @since 0.1.0
 */
export const htmlPattern = /<\/?[A-Za-z!?]/

const noHtml = Schema.makeFilter<string>(
  (text) => htmlPattern.test(text) ? "must not contain HTML; blocks are declared values, never markup" : true
)

/**
 * A one-line title or label: non-empty, bounded, one line, no HTML.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Title = Schema.NonEmptyString.check(
  Schema.isMaxLength(maximumTitleLength),
  Schema.isPattern(/^[^\r\n]*$/),
  noHtml
)

/**
 * A paragraph of plain text: non-empty, bounded, no HTML.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Prose = Schema.NonEmptyString.check(Schema.isMaxLength(maximumTextLength), noHtml)

/**
 * A link target: an absolute `http` or `https` URL, or an origin-relative
 * path starting with one `/`. Protocol-relative links, backslashes, control
 * characters and malformed URLs are refused.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Url = Schema.NonEmptyString.check(
  Schema.isMaxLength(maximumUrlLength),
  Schema.isPattern(/^(?:https?:\/\/(?![/?#])|\/(?!\/))/i),
  Schema.makeFilter<string>((value) => {
    // Browsers normalize backslashes and controls; reject them before parsing.
    // eslint-disable-next-line no-control-regex
    if (/[\s\u0000-\u001f\u007f<>"'\\]/.test(value) || /%(?![0-9a-f]{2})/i.test(value)) {
      return "must not contain unsafe characters or malformed escapes"
    }
    try {
      new URL(value, "https://home.invalid")
      return true
    } catch {
      return "must be an HTTP(S) URL or an origin-relative path"
    }
  })
)

/**
 * Where a home's docs are listed: the absolute `https` URL of the docs site's
 * index in the `llms.txt` format, such as `https://vibelang.sh/llms.txt`,
 * with no user or password. `@smthrs/views`' `Docs` reads the index.
 *
 * @category schemas
 * @since 0.1.0
 */
export const DocsUrl = Url.check(
  Schema.isPattern(/^https:\/\/[^\s<>"'@]+$/i)
)

/**
 * A relative path that cannot escape the repository.
 *
 * @category schemas
 * @since 0.1.0
 */
export const RepositoryPath = Schema.NonEmptyString.check(
  Schema.isMaxLength(1024),
  noHtml,
  Schema.makeFilter<string>((value) =>
    value.startsWith("/") || value.includes("\\") ||
      value.split("/").some((part) => part === "" || part === "." || part === "..") ||
      /[%:?#]/.test(value) || [...value].some((character) => character.charCodeAt(0) < 0x20)
      ? "must be a relative in-repository path" :
      true
  )
)

/**
 * A flow's name as a home names it: a slash command or a repository flow,
 * at most {@link maximumTitleLength} characters.
 *
 * @category schemas
 * @since 0.1.0
 */
export const FlowName = Schema.NonEmptyString.check(
  Schema.isMaxLength(maximumTitleLength),
  Schema.isPattern(/^[a-z0-9_-]+(?:[./][a-z0-9_-]+)*$/)
)

/**
 * A short line of prose: non-empty, one line, at most
 * {@link maximumLineLength} characters, no HTML.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Line = Schema.NonEmptyString.check(
  Schema.isMaxLength(maximumLineLength),
  Schema.isPattern(/^[^\r\n]*$/),
  noHtml
)

/**
 * A shell command a person copies, such as `npm install effect`: one line, at
 * most {@link maximumLineLength} characters, no HTML. A page shows it as text
 * and runs nothing.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Command = Line

/**
 * A `code` block's source: non-empty, at most {@link maximumCodeLength}
 * characters, no NUL. It may hold `<` and `>`, since source code does, and a
 * page draws it as text, never as markup.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Code = Schema.NonEmptyString.check(
  Schema.isMaxLength(maximumCodeLength),
  // NUL is exactly what the pattern refuses; the app's stored homes hash this very pattern (apps/mvp/src/device).
  // eslint-disable-next-line no-control-regex
  Schema.isPattern(/^[^\u0000]*$/)
)

/**
 * The language a `code` block is written in, as a lowercase name such as
 * `ts`, `tsx`, `sh` or `json`: a page may color it, and shows it as plain
 * text otherwise.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Language = Schema.NonEmptyString.check(Schema.isPattern(/^[a-z][a-z0-9+#-]{0,19}$/))

/**
 * A calendar date, `YYYY-MM-DD`, that exists.
 *
 * @category schemas
 * @since 0.1.0
 */
export const IsoDate = Schema.String.check(
  Schema.makeFilter<string>((value) => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (match === null) return "must be a date, YYYY-MM-DD"
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
    const date = new Date(0)
    date.setUTCFullYear(year, month - 1, day)
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
      ? true
      : "must be a date that exists"
  })
)

/**
 * A link: a label and the safe absolute or origin-relative URL it opens.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Link = Schema.Struct({ label: Title, url: Url })

/**
 * Who may see a section:
 *
 * - `everyone`: anyone who may open the repository's page, signed out
 *   included;
 * - `contributor`: anyone signed in with a role on the repository, a Guest
 *   included, and anyone at all when the home opens its contributors'
 *   sections ({@link Contributors});
 * - `maintainer`: a Maintainer and above.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Audience = Schema.Literals(["everyone", "contributor", "maintainer"])

/**
 * Who may see a section.
 *
 * @category models
 * @since 0.1.0
 */
export type Audience = typeof Audience.Type

/**
 * The audiences, from the widest to the narrowest.
 *
 * @category constants
 * @since 0.1.0
 */
export const audiences: ReadonlyArray<Audience> = ["everyone", "contributor", "maintainer"]

/**
 * Who counts as a contributor to a home: `role`, a person signed in with a
 * role on the repository (the default); or `anyone`, everyone with the link,
 * for a repository that welcomes contributions from anyone.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Contributors = Schema.Literals(["role", "anyone"])

/**
 * Who counts as a contributor to a home.
 *
 * @category models
 * @since 0.1.0
 */
export type Contributors = typeof Contributors.Type

/**
 * A paragraph of plain text under an optional title.
 *
 * @category schemas
 * @since 0.1.0
 */
export const TextBlock = Schema.Struct({
  type: Schema.Literal("text"),
  title: Schema.optional(Title),
  text: Prose
})

/**
 * A list of links under an optional title: each a label and the URL it opens.
 *
 * @category schemas
 * @since 0.1.0
 */
export const LinksBlock = Schema.Struct({
  type: Schema.Literal("links"),
  title: Schema.optional(Title),
  links: Schema.NonEmptyArray(Link).check(Schema.isMaxLength(maximumEntries))
})

/**
 * The repository's flows, which the page lists from its own catalog: the
 * block carries no rows.
 *
 * @category schemas
 * @since 0.1.0
 */
export const FlowsBlock = Schema.Struct({
  type: Schema.Literal("flows"),
  title: Schema.optional(Title)
})

/**
 * A prompt: a heading over the way to ask, and the flow that takes the
 * question, if not the conversation itself.
 *
 * @category schemas
 * @since 0.1.0
 */
export const PromptBlock = Schema.Struct({
  type: Schema.Literal("prompt"),
  flow: Schema.optional(FlowName),
  title: Schema.optional(Title),
  placeholder: Schema.optional(Title)
})

/**
 * The pictures an app block may wear: what the flow's result looks like.
 *
 * @category schemas
 * @since 0.1.0
 */
export const AppPicture = Schema.Literals(["issue", "review", "wiki", "schedule"])

/**
 * An app: one flow's button, with a title and a picture. A page shows it only
 * when it has that flow.
 *
 * @category schemas
 * @since 0.1.0
 */
export const AppBlock = Schema.Struct({
  type: Schema.Literal("app"),
  flow: FlowName,
  title: Title,
  picture: AppPicture
})

/**
 * A Markdown file of the repository, read at the home's own commit.
 *
 * @category schemas
 * @since 0.1.0
 */
export const MarkdownBlock = Schema.Struct({
  type: Schema.Literal("markdown"),
  path: RepositoryPath,
  title: Schema.optional(Title)
})

/**
 * The repository's live stack of changes, which the page reads itself: the
 * block carries no rows.
 *
 * @category schemas
 * @since 0.1.0
 */
export const StackBlock = Schema.Struct({
  type: Schema.Literal("stack"),
  title: Schema.optional(Title)
})

/**
 * The view a repository flow declares, drawn in this place.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ViewBlock = Schema.Struct({
  type: Schema.Literal("view"),
  flow: FlowName
})

/**
 * A project's opening: its name, a tagline, a paragraph, the command that
 * installs it, up to {@link maximumActions} links (the first is the primary
 * one) and an announcement above the name.
 *
 * @category schemas
 * @since 0.1.0
 */
export const HeroBlock = Schema.Struct({
  type: Schema.Literal("hero"),
  title: Title,
  tagline: Schema.optional(Line),
  text: Schema.optional(Line),
  install: Schema.optional(Command),
  actions: Schema.optional(Schema.NonEmptyArray(Link).check(Schema.isMaxLength(maximumActions))),
  announcement: Schema.optional(Link)
})

/**
 * Source code shown as an example, with the file it would live in and its
 * language.
 *
 * @category schemas
 * @since 0.1.0
 */
export const CodeBlock = Schema.Struct({
  type: Schema.Literal("code"),
  title: Schema.optional(Title),
  file: Schema.optional(Title),
  language: Schema.optional(Language),
  code: Code
})

/**
 * One card: a title, a line under it, a small label above it (such as a
 * package's name) and the URL it opens.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Card = Schema.Struct({
  title: Title,
  text: Schema.optional(Line),
  label: Schema.optional(Title),
  url: Schema.optional(Url)
})

/**
 * A grid of up to {@link maximumEntries} cards, with a link to the rest.
 *
 * @category schemas
 * @since 0.1.0
 */
export const CardsBlock = Schema.Struct({
  type: Schema.Literal("cards"),
  title: Schema.optional(Title),
  cards: Schema.NonEmptyArray(Card).check(Schema.isMaxLength(maximumEntries)),
  more: Schema.optional(Link)
})

/**
 * One stat: a short value over its label, such as `MIT` over `License`.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Stat = Schema.Struct({ value: Title, label: Title })

/**
 * A row of up to {@link maximumStats} declared facts. They are the
 * repository's own words, never counted by the page.
 *
 * @category schemas
 * @since 0.1.0
 */
export const StatsBlock = Schema.Struct({
  type: Schema.Literal("stats"),
  title: Schema.optional(Title),
  stats: Schema.NonEmptyArray(Stat).check(Schema.isMaxLength(maximumStats))
})

/**
 * One release: its name, the page that describes it, its date and a line of
 * what changed.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Release = Schema.Struct({
  name: Title,
  url: Url,
  date: IsoDate,
  summary: Schema.optional(Line)
})

/**
 * Up to {@link maximumEntries} releases, newest first as declared, with a link
 * to the rest.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ReleasesBlock = Schema.Struct({
  type: Schema.Literal("releases"),
  title: Schema.optional(Title),
  releases: Schema.NonEmptyArray(Release).check(Schema.isMaxLength(maximumEntries)),
  more: Schema.optional(Link)
})

/**
 * The repository's issues and pull requests at a glance, which the page
 * reads itself: how many are proposed, accepted and not accepted, the ones
 * that need triage, and the pull requests waiting. The block carries no rows.
 *
 * @category schemas
 * @since 0.1.0
 */
export const IssuesBlock = Schema.Struct({
  type: Schema.Literal("issues"),
  title: Schema.optional(Title)
})

/**
 * A key a person presses for an `action` block's button: one lowercase letter.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Key = Schema.String.check(Schema.isPattern(/^[a-z]$/))

/**
 * A primary button that runs one flow when a person presses it, or presses
 * its `key` while not typing, such as New branch: unlike an `app` block, it
 * starts the flow at once rather than opening the composer. A page shows it
 * only when it has that flow.
 *
 * @category schemas
 * @since 0.1.0
 */
export const ActionBlock = Schema.Struct({
  type: Schema.Literal("action"),
  flow: FlowName,
  title: Title,
  key: Schema.optional(Key)
})

/**
 * Recent flow runs, which the page reads itself, failures first. The block
 * carries no rows.
 *
 * @category schemas
 * @since 0.1.0
 */
export const RunsBlock = Schema.Struct({
  type: Schema.Literal("runs"),
  title: Schema.optional(Title)
})

/**
 * One declared block.
 *
 * @category schemas
 * @since 0.1.0
 */
export const Block = Schema.Union([
  TextBlock,
  LinksBlock,
  FlowsBlock,
  PromptBlock,
  MarkdownBlock,
  StackBlock,
  AppBlock,
  ViewBlock,
  HeroBlock,
  CodeBlock,
  CardsBlock,
  StatsBlock,
  ReleasesBlock,
  IssuesBlock,
  RunsBlock,
  ActionBlock
])

/**
 * One declared block.
 *
 * @category models
 * @since 0.1.0
 */
export type Block = typeof Block.Type

/**
 * The kinds of block this reader knows, by their `type`.
 *
 * @category constants
 * @since 0.1.0
 */
export const kinds: ReadonlyArray<Block["type"]> = [
  "text",
  "links",
  "flows",
  "prompt",
  "markdown",
  "stack",
  "app",
  "view",
  "hero",
  "code",
  "cards",
  "stats",
  "releases",
  "issues",
  "runs",
  "action"
]

/**
 * The kinds of block whose rows a page reads itself, under its own access
 * checks: the declaration names the block, never its data.
 *
 * @category constants
 * @since 0.1.0
 */
export const liveKinds: ReadonlyArray<Block["type"]> = ["flows", "stack", "issues", "runs"]

/**
 * A section's heading and audience, as declared. A section's blocks are read
 * one by one, so a block of a kind this reader doesn't know is skipped there
 * as anywhere.
 *
 * @category schemas
 * @since 0.1.0
 */
export const SectionHeading = Schema.Struct({
  title: Schema.optional(Title),
  audience: Schema.optional(Audience)
})

/**
 * One section of a home: an optional heading, who may see it, and its blocks.
 *
 * @category models
 * @since 0.1.0
 */
export interface Section {
  readonly title?: string
  readonly audience: Audience
  readonly blocks: ReadonlyArray<Block>
}

/**
 * Why a file is not a home:
 *
 * - `json`: the text is not JSON;
 * - `shape`: it is not an object with either a `blocks` array or a
 *   `sections` array (both is refused too), its `contributors` isn't one
 *   of {@link Contributors}, or its `docs` isn't a {@link DocsUrl};
 * - `sections`: it declares more than {@link maximumSections} sections;
 * - `section`: a section is not an object with a `blocks` array, or its title
 *   or audience breaks its bounds;
 * - `blocks`: it declares more than {@link maximumBlocks} blocks in all,
 *   unknown kinds included;
 * - `block`: a block of a known kind breaks its bounds, such as a title over
 *   {@link maximumTitleLength} characters, HTML in a string or a link that
 *   isn't an absolute `http` or `https` URL or a safe origin-relative path.
 *
 * @category models
 * @since 0.1.0
 */
export type Invalid = "json" | "shape" | "sections" | "section" | "blocks" | "block"

/**
 * What {@link read} answers: the sections to draw, in order, each with its
 * blocks, and how many blocks it skipped because their kind is unknown; or
 * why the file is not a home. A home may declare no blocks at all.
 *
 * @category models
 * @since 0.1.0
 */
export type Read =
  | {
    readonly _tag: "Declared"
    readonly sections: ReadonlyArray<Section>
    readonly contributors: Contributors
    /** The docs index the home declares, a {@link DocsUrl}; absent when it declares none. */
    readonly docs?: string
    readonly skipped: number
  }
  | { readonly _tag: "Invalid"; readonly reason: Invalid }

const known = new Set<unknown>(kinds)
const decodeBlock = Schema.decodeUnknownResult(Block)
const decodeHeading = Schema.decodeUnknownResult(SectionHeading)
const isContributors = Schema.is(Contributors)
const isDocsUrl = Schema.is(DocsUrl)

/** A block that names a kind as a string this reader doesn't know: a newer declaration's. */
const unknownKind = (value: unknown): boolean => {
  if (typeof value !== "object" || value === null) return false
  const type: unknown = (value as { readonly type?: unknown }).type
  return typeof type === "string" && !known.has(type)
}

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/**
 * Reads `.smithers/home.json`'s text: the sections it declares, or why it is
 * not a home. A file with `blocks` is one section for everyone; a file with
 * `sections` names each section's audience, `everyone` when it names none, and
 * may say `"contributors": "anyone"` to show its contributors' sections to
 * everyone with the link, and `"docs"` to name its docs index. A
 * block of a kind this reader doesn't know is skipped and counted; any other
 * block that breaks its schema makes the whole file invalid, so a page never
 * draws half of a home. The answer carries no text from the file but the
 * sections themselves.
 *
 * @example
 * ```ts
 * import { Home } from "@smthrs/views"
 *
 * const home = Home.read('{"blocks":[{"type":"text","text":"Hello."},{"type":"chart"}]}')
 * // { _tag: "Declared", sections: [{ audience: "everyone", blocks: [{ type: "text", text: "Hello." }] }],
 * //   contributors: "role", skipped: 1 }
 * ```
 *
 * @category reading
 * @since 0.1.0
 */
export const read = (text: string): Read => {
  let document: unknown
  try {
    document = JSON.parse(text)
  } catch {
    return { _tag: "Invalid", reason: "json" }
  }
  if (!isObject(document)) return { _tag: "Invalid", reason: "shape" }
  const { blocks, sections, contributors = "role", docs } = document
  if (!isContributors(contributors)) return { _tag: "Invalid", reason: "shape" }
  if (docs !== undefined && !isDocsUrl(docs)) return { _tag: "Invalid", reason: "shape" }
  const declared: ReadonlyArray<unknown> | undefined = Array.isArray(blocks) && sections === undefined
    ? [{ blocks }]
    : Array.isArray(sections) && blocks === undefined
    ? sections
    : undefined
  if (declared === undefined) return { _tag: "Invalid", reason: "shape" }
  if (declared.length > maximumSections) return { _tag: "Invalid", reason: "sections" }
  let count = 0
  for (const section of declared) {
    if (!isObject(section) || !Array.isArray(section.blocks)) return { _tag: "Invalid", reason: "section" }
    count += section.blocks.length
  }
  if (count > maximumBlocks) return { _tag: "Invalid", reason: "blocks" }
  const read: Array<Section> = []
  let skipped = 0
  for (const section of declared as ReadonlyArray<Readonly<Record<string, unknown>>>) {
    const heading = decodeHeading(section)
    if (Result.isFailure(heading)) return { _tag: "Invalid", reason: "section" }
    const drawn: Array<Block> = []
    for (const entry of section.blocks as ReadonlyArray<unknown>) {
      if (unknownKind(entry)) {
        skipped++
        continue
      }
      const decoded = decodeBlock(entry)
      if (Result.isFailure(decoded)) return { _tag: "Invalid", reason: "block" }
      drawn.push(decoded.success)
    }
    const { title, audience = "everyone" } = heading.success
    read.push(title === undefined ? { audience, blocks: drawn } : { title, audience, blocks: drawn })
  }
  return docs === undefined
    ? { _tag: "Declared", sections: read, contributors, skipped }
    : { _tag: "Declared", sections: read, contributors, docs, skipped }
}

/**
 * Whether a viewer of audience `viewer` may see a section for `section`: a
 * maintainer sees every section, a contributor every section but a
 * maintainer's, and anyone else only `everyone`'s.
 *
 * @example
 * ```ts
 * import { Home } from "@smthrs/views"
 *
 * Home.sees("contributor", "maintainer") // false
 * Home.sees("maintainer", "contributor") // true
 * ```
 *
 * @category audiences
 * @since 0.1.0
 */
export const sees = (viewer: Audience, section: Audience): boolean =>
  audiences.indexOf(viewer) >= audiences.indexOf(section)

/**
 * The sections a viewer of audience `viewer` may see, in order. A page that
 * holds a whole home calls this before drawing it; a server that answers a
 * home calls it before sending one, so a viewer never receives a section
 * meant for others.
 *
 * @category audiences
 * @since 0.1.0
 */
export const visible = (sections: ReadonlyArray<Section>, viewer: Audience): ReadonlyArray<Section> =>
  sections.filter((section) => sees(viewer, section.audience))

/**
 * The audience a viewer has on a home that says who counts as a contributor:
 * with `anyone`, everyone is at least a contributor; otherwise the audience
 * stands.
 *
 * @example
 * ```ts
 * import { Home } from "@smthrs/views"
 *
 * Home.widen("everyone", "anyone") // "contributor"
 * Home.widen("everyone", "role") // "everyone"
 * ```
 *
 * @category audiences
 * @since 0.1.0
 */
export const widen = (viewer: Audience, contributors: Contributors): Audience =>
  viewer === "everyone" && contributors === "anyone" ? "contributor" : viewer
