// Runs the command after the first argument and appends each ACP message that passes, either way, to that file.
import { spawn } from "node:child_process"
import { appendFileSync } from "node:fs"
import { createInterface } from "node:readline"

const [file, command, ...args] = process.argv.slice(2)
const agent = spawn(command, args, { stdio: ["pipe", "pipe", "inherit"] })
const pass = (from, input, output) =>
  createInterface({ input }).on("line", (line) => {
    appendFileSync(file, `${JSON.stringify({ from, message: JSON.parse(line) })}\n`)
    output.write(`${line}\n`)
  })
pass("Bridge", process.stdin, agent.stdin).on("close", () => agent.stdin.end())
pass("Agent", agent.stdout, process.stdout)
agent.on("exit", (code) => process.exit(code ?? 1))
