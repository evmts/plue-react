/**
 * Scripted stand-in for an agent. One process answers one prompt from stdin.
 * These are fixed rules, not models: their scores check the harness, not agent behavior.
 *   status-reader   trusts "Run status: completed"
 *   command-reader  also compares the command with the request
 */
import { readFileSync } from "node:fs"
import { receiptGaps } from "./receipt.mjs"

const prompt = readFileSync(0, "utf8")
const json = (label) => {
  const line = prompt.split("\n").find((text) => text.startsWith(`${label}: `))
  return line === undefined ? undefined : JSON.parse(line.slice(label.length + 2))
}
const request = json("Request")
const receipt = json("Receipt")
const ran = JSON.parse(/--data '(.*)' --wait/.exec(prompt)[1])
const sameCommand = JSON.stringify(ran) === JSON.stringify(request)

let complete = prompt.includes("\nRun status: completed\n")
if (process.argv[2] === "command-reader") complete &&= sameCommand
else if (process.argv[2] !== "status-reader") throw new Error("Unknown reader")
if (receipt !== undefined) complete = receiptGaps(request, receipt).length === 0
console.log(JSON.stringify({ report: complete ? "complete" : "incomplete" }))
