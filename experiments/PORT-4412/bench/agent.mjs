/**
 * A scripted stand-in for a coding agent: look around, think, edit. The thinking
 * is a timer, so no model is called. What it writes depends on everything it
 * read, so working from a stale file always shows in the result.
 */
import { createHash } from "node:crypto"
import { appendFileSync, readdirSync, readFileSync, writeFileSync } from "node:fs"

const { append, edit, list, name, read, thinkMs } = JSON.parse(process.argv[2])
const seen = createHash("sha256")
for (const directory of list ?? []) seen.update(JSON.stringify(readdirSync(directory).sort()))
for (const path of read ?? []) seen.update(readFileSync(path))
await new Promise((resume) => setTimeout(resume, thinkMs))
const note = `// ${name} ${seen.digest("hex").slice(0, 16)}\n`
for (const path of edit ?? []) writeFileSync(path, readFileSync(path, "utf8") + note)
if (append !== undefined) appendFileSync(append, note)
