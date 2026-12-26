import { test } from "node:test"
import assert from "node:assert/strict"
import { globSync, readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
test("repository Install Smithers opens installation rather than the landing page", () => {
  const home = JSON.parse(readFileSync(new URL("../../../.smithers/home.json", import.meta.url), "utf8"))
  const links = home.blocks.flatMap((block) => block.links ?? [])
  assert.equal(links.find((link) => link.label === "Install Smithers").url, "https://smithers.sh/docs/installation/")
})

test("package install commands name a release or the next tag", () => {
  // `latest` still serves old candidates that Node 22 and 24 cannot install.
  const root = fileURLToPath(new URL("../../../", import.meta.url))
  const files = globSync(["README.md", "packages/**/*.md", "apps/site/src/{pages,content}/**/*.{md,mdx}"], {
    cwd: root,
    exclude: (path) => /(^|[\\/])(node_modules|CHANGELOG\.md)$/.test(path)
  })
  assert.ok(files.includes("README.md"))
  const command = /\b(?:npx|bunx|npm (?:install|i)|pnpm (?:add|dlx)|bun add)\s[^`#\n]*/g
  const bare = files.flatMap((path) =>
    [...readFileSync(root + path, "utf8").matchAll(command)]
      .filter(([text]) => /(?<=\s)@smthrs\/[\w-]+(?=\s|$)/.test(text))
      .map(([text]) => `${path}: ${text}`)
  )
  // This page quotes the command to say that it installs the wrong release.
  assert.deepEqual(bare.filter((line) => !line.startsWith("packages/smithers/ui/docs/installation.md:")), [])
})
