/**
 * Renders the views each saved run is shown in.
 *
 *   node views.mjs --write --cli <node_modules/@smthrs/cli>
 *   node views.mjs --check --cli <node_modules/@smthrs/cli>
 *
 * `raw` and `status` come from the real `@smthrs/cli` Forensics module, so the
 * comparison is against what Smithers prints today. `views.json` holds the
 * result, and everything else runs without the CLI installed.
 */
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { returnCard } from "./card.mjs"
import { runs } from "./runs.mjs"

export const loadForensics = (cli) => import(pathToFileURL(join(resolve(cli), "dist/esm/Forensics.js")).href)

export const render = (Forensics, saved) =>
  Object.fromEntries(saved.map(({ events, run }) => {
    const digest = Forensics.digest(events, run.runId)
    return [run.runId, {
      digest: JSON.parse(JSON.stringify(digest)),
      raw: Forensics.renderTranscript(events, run.runId),
      status: Forensics.renderDiagnosis(run, digest),
      card: returnCard(run, events, digest).text
    }]
  }))

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [mode, flag, cli] = process.argv.slice(2)
  if (!["--write", "--check"].includes(mode) || flag !== "--cli" || cli === undefined) {
    throw new Error("usage: views.mjs --write|--check --cli <node_modules/@smthrs/cli>")
  }
  const path = new URL("./views.json", import.meta.url)
  const text = `${JSON.stringify(render(await loadForensics(cli), runs), null, 2)}\n`
  if (mode === "--write") writeFileSync(path, text)
  else if (readFileSync(path, "utf8") !== text) throw new Error("views.json is stale: run with --write")
  console.log(`views.json ${mode === "--write" ? "written" : "matches the CLI"}`)
}
