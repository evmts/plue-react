/**
 * node run.mjs            replay 48 scripted sessions, one process each, and print the answers
 * node run.mjs --plan A B print the 48 prompts for two live agents named A and B; calls nothing
 */
import { spawn } from "node:child_process"
import { mkdtempSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { buildSessions } from "./sessions.mjs"

const READERS = ["status-reader", "command-reader"]
const { recordings } = JSON.parse(readFileSync(new URL("./fixtures/recordings.json", import.meta.url), "utf8"))

const ask = ({ id, agent, prompt }) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL("./reader.mjs", import.meta.url)), agent], {
      cwd: mkdtempSync(join(tmpdir(), "setup-session-")),
      env: {},
      stdio: ["pipe", "pipe", "inherit"]
    })
    let output = ""
    child.stdout.on("data", (data) => (output += data))
    child.on("error", reject)
    child.on("close", (code) =>
      code === 0 ? resolve({ session: id, ...JSON.parse(output) }) : reject(new Error(`session ${id} exited ${code}`)))
    child.stdin.end(prompt)
  })

if (process.argv[2] === "--plan") {
  // Only the id and prompt may reach an agent. The rest is for the operator.
  console.log(JSON.stringify(buildSessions(recordings, process.argv.slice(3)), null, 2))
} else {
  const sessions = buildSessions(recordings, READERS)
  const answers = []
  for (let i = 0; i < sessions.length; i += 4) answers.push(...await Promise.all(sessions.slice(i, i + 4).map(ask)))
  console.log(JSON.stringify({ kind: "scripted", agents: READERS, answers }, null, 2))
}
