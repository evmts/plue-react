/**
 * One host in one fresh process: time from composing the host to its first
 * answer, then the CPU that a read costs, helper processes included.
 * `node bench/one.ts <host> <root> <file> <reads>` prints one JSON line.
 */
import { readFileSync } from "node:fs"
import { session } from "../test/support.ts"
import { hosts } from "./hosts.ts"

/** User and system time of this process and of every child it has waited for. */
const cpuMs = () => {
  const text = readFileSync("/proc/self/stat", "utf8")
  const fields = text.slice(text.lastIndexOf(")") + 2).split(" ")
  return fields.slice(11, 15).reduce((sum, ticks) => sum + Number(ticks) * 10, 0)
}

const [name, root, file, reads] = process.argv.slice(2) as [string, string, string, string]
const expected = readFileSync(file, "utf8")
const start = performance.now()
const own = await session(root, hosts(root)[name]!)
const check = async () => {
  if (await own.run(own.fs.readFileString(file)) !== expected) throw new Error("wrong content")
}
await check()
const firstMs = performance.now() - start
const before = cpuMs()
for (let read = 0; read < Number(reads); read++) await check()
await own.close()
await new Promise((resolve) => setTimeout(resolve, 200))
console.log(JSON.stringify({ name, firstMs, cpuMsPerRead: (cpuMs() - before) / Number(reads) }))
