import { readFileSync } from "node:fs"

const ci = "packages/ci/docs/"
const site = "apps/site/public/docs/"
const reference = ci + "reference/cli.md"
const quickstart = ci + "getting-started/quickstart.md"

interface Source {
  file: string
  start?: string
  end?: string
}

export const sources = {
  onboard: { file: "packages/ci/scripts/site/onboarding-prompt.md" },
  // The quickstart quotes the agent prompt. Its opening sentence changes as the workflow evolves.
  benchmark: { file: ci + "README.md", start: "\n> ", end: "## Feature guides" },
  setup: { file: reference, start: "## Set up live verification", end: "## Flags" },
  saved: { file: reference, start: "## Saved benchmarks", end: "## Output" },
  output: { file: reference, start: "## Output", end: "## Why a job is not replayed" },
  credentials: { file: quickstart, start: "## When CI needs API keys", end: "## Compare on a pull request" },
  bug: { file: quickstart, start: "## Report a Smithers CI bug" },
  modes: { file: ci + "concepts/modes.md" },
  agents: { file: ci + "getting-started/agents.md" },
  cloud: { file: ci + "cloud.md" },
  inventory: { file: ci + "cheat-sheet.md", end: "## Key environment variables" },
  skill: { file: ".agents/skills/smithers-ci/SKILL.md" },
  index: { file: "apps/site/public/llms.txt", end: "## Reference" },
  local: { file: site + "local-quickstart.md" },
  start: { file: site + "quickstart.md" },
  flows: { file: site + "flows.md" },
  chat: { file: site + "commands.md" },
  factory: { file: site + "factory.md" },
  build: { file: ".agents/skills/smithers-factory/SKILL.md" }
} satisfies Record<string, Source>

export type Guide = keyof typeof sources

export function excerpt(key: Guide) {
  const { file, start, end }: Source = sources[key]
  const text = readFileSync(new URL("../../../../" + file, import.meta.url), "utf8")
  const left = start ? text.indexOf(start) : 0
  const right = end ? text.indexOf(end, left) : text.length
  const content = text.slice(left, right).trim()
  if (left < 0 || right <= left || !content) throw new Error("Missing documentation for " + key + " in " + file)
  return { file, content }
}
