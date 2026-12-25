/**
 * Record the twelve outcomes with the real Advanced Setup implementation.
 * Usage: node record.mjs <smithers source directory> <source SHA> [output file]
 * Homes are synthetic directories under $TMPDIR and are left in place.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { CASES } from "./cases.mjs"
import { makeReceipt } from "./receipt.mjs"

const SKILL = "---\nname: smithers\ndescription: Synthetic skill\n---\n# Smithers\n"

/** Judge completion from the files alone, without asking the setup code. */
export const filesComplete = (request, profile) =>
  request.targets.every((target) => {
    const skill = join(profile(target), "skills/smithers/SKILL.md")
    if (!existsSync(skill) || !readFileSync(skill, "utf8").startsWith(SKILL)) return false
    if (!request.hooks) return true
    const config = join(profile(target), target.startsWith("claude") ? "settings.json" : "hooks.json")
    try {
      return JSON.parse(readFileSync(config, "utf8")).hooks.SessionStart
        .some((group) => group.hooks.some((hook) => hook.command.includes("Use the Smithers skill")))
    } catch {
      return false
    }
  })

export const record = async (source, sha) => {
  const { runSetup } = await import(pathToFileURL(join(resolve(source), ".smithers/flows/advanced-setup/setup.mjs")))
  const recordings = CASES.map((item) => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "setup-receipt-")))
    const accountsDir = join(home, "accounts")
    const path = join(home, "bin")
    const profile = (target) => join(accountsDir, target)
    for (const name of [path, profile("claude-team"), profile("codex-dev")]) mkdirSync(name, { recursive: true })
    for (const client of item.clients ?? ["claude", "codex"]) symlinkSync(process.execPath, join(path, client))
    const setup = (options) => runSetup(options, { home, accountsDir, path, skill: SKILL })
    const write = (target, name, text) => {
      const file = join(profile(target), name)
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, text)
    }
    const tools = { setup, write }
    item.arrange?.(tools)
    const ran = item.ran ?? item.request
    const rows = setup(ran)
    item.after?.(tools)
    const receipt = makeReceipt(item.request, setup({ ...item.request, mode: "verify" }))
    const complete = filesComplete(item.request, profile)
    if (complete !== item.complete) throw new Error(`${item.id}: files disagree with the expected label`)
    return { id: item.id, complete, request: item.request, ran, rows, receipt }
  })
  return { version: 1, source: "smithersai/smithers", sha, synthetic: true, recordings }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [source, sha, output] = process.argv.slice(2)
  if (!source || !/^[0-9a-f]{40}$/.test(sha ?? "")) throw new Error("Usage: node record.mjs <source> <sha> [output]")
  const file = output ?? fileURLToPath(new URL("./fixtures/recordings.json", import.meta.url))
  writeFileSync(file, JSON.stringify(await record(source, sha), null, 2) + "\n")
}
