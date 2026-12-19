import { readFileSync } from "node:fs"
import type { Case } from "./cases.ts"

const docs = (name: string) => readFileSync(new URL("../../../../apps/site/public/" + name, import.meta.url), "utf8")
const documentation = {
  "llms.txt": docs("llms.txt").split("## Reference")[0],
  "docs/quickstart.md": docs("docs/quickstart.md")
}

export async function snapshot(item: Case) {
  const files: Record<string, unknown> = {}
  for (const path of item.paths) {
    const response = await fetch(`https://raw.githubusercontent.com/${item.repo}/${item.sha}/${path}`, {
      redirect: "error",
      signal: AbortSignal.timeout(20_000)
    })
    if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`)
    const text = await response.text()
    files[path] = path === "package.json" ? { scripts: JSON.parse(text).scripts } : text
  }
  return JSON.stringify({ repo: item.repo, sha: item.sha, files, documentation })
}
