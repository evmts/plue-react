import { existsSync } from "node:fs"
import { join } from "node:path"
import { expect, test } from "vitest"
import { DOCS_PAGES } from "../../../site/docs-redirect/src/docsRedirectMap.ts"
import { app, APP_README, brokenLinks, code, fences, GUIDE, INDEX, linksOf, read, root, section, table } from "./markdown.ts"

const manifest = JSON.parse(read("apps/agent-site/package.json")) as { readonly name: string; readonly scripts: Record<string, string> }
const PAGES = [GUIDE, APP_README]

test("every link to this repository resolves", () => {
  for (const page of [...PAGES, INDEX]) expect(brokenLinks(page), page).toEqual([])
})

test("the package's documentation links the guide, and its old address redirects to it", () => {
  expect(linksOf(INDEX)).toContain("./guides/connect-your-agent.md")
  expect(DOCS_PAGES.get("agent")?.get("/guides/connect-your-agent/")).toBe(`https://github.com/smithersai/smithers/blob/main/${GUIDE}`)
})

test("every pnpm command names a script of this app", () => {
  const commands = PAGES.flatMap((page) => fences(read(page))).filter(({ language }) => language === "bash")
    .flatMap(({ body }) => body.split("\n")).filter((line) => line.includes("--filter"))
  expect(commands.length).toBeGreaterThan(0)
  for (const command of commands) {
    const match = /^pnpm --filter (\S+) (\S+)/.exec(command)
    expect(match?.[1], command).toBe(manifest.name)
    expect(Object.keys(manifest.scripts), command).toContain(match?.[2])
  }
})

test("both pages name the Node release and the pnpm version this repository pins", () => {
  const { packageManager } = JSON.parse(read("package.json")) as { readonly packageManager: string }
  for (const page of PAGES) expect(read(page).replace(/\s+/g, " "), page).toContain(`pnpm ${packageManager.replace("pnpm@", "")}`)
  expect(read(GUIDE)).toContain(`Node.js ${read(".node-version").trim()} or later`)
  expect(existsSync(join(root, ".node-version"))).toBe(true)
})

test("every path in the layout exists", () => {
  for (const [path] of table(section(read(APP_README), "Layout"))) expect(existsSync(join(app, code(path!))), path).toBe(true)
})

/** `pnpm docs:check` refuses a packed page with this link: `agent` is on its list of retired documentation hosts. */
test("the packed guide has no full link to the site", () => {
  expect(read(GUIDE)).not.toMatch(/https?:\/\/agent\.smithers\.sh/)
})
