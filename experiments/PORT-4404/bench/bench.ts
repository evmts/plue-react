/**
 * The same edits, on the same synthetic checkout, through each way to serve `Jj` on Node.
 *
 *   node bench/bench.ts <directory> [files=1000] [rounds=5] [kinds=A,B,B0,B+,C]
 *
 * A `NodeJj` as published. B the published wasm engine behind the published `BrowserJj`, over plain `node:fs`; it
 * cannot pass a link, so B0 is the same on a checkout without any. B+ the same with `WasmOnNode`'s overlay. C this
 * experiment. Each run is its own process with a store of its own, in rotating order, and leaves the checkout as it
 * found it. A directory used before gets more rounds, and the summary covers them all.
 */
import { Jj } from "@smthrs/jj"
import * as BrowserJj from "@smthrs/jj/browser/BrowserJj"
import type { SyncFsLike } from "@smthrs/jj/browser/WasiFs"
import * as NodeJj from "@smthrs/jj/node/NodeJj"
import * as Effect from "effect/Effect"
import { execFileSync } from "node:child_process"
import fsDefault, * as fs from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { loadavg } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import * as EmbeddedJj from "../src/EmbeddedJj.ts"
import * as WasmOnNode from "./WasmOnNode.ts"

type Service = Pick<Jj, "snapshot" | "restore" | "diff" | "status">
type Kind = "A" | "B" | "B0" | "B+" | "C"

/** Source files in forty directories, one in fifty executable, some links, and an ignored dependency tree. */
const checkout = (root: string, files: number, links: boolean): void => {
  const body = (n: number): string =>
    Array.from(
      { length: 20 + (n * 7) % 180 },
      (_, line) => `export const v${n}_${line} = ${(n * 31 + line * 17) % 9973}\n`
    ).join("")
  for (let n = 0; n < 40; n++) fs.mkdirSync(join(root, `src/m${n}`), { recursive: true })
  for (let n = 0; n < files; n++) {
    fs.writeFileSync(join(root, `src/m${n % 40}/f${n}.ts`), body(n), { mode: n % 50 === 0 ? 0o755 : 0o644 })
  }
  if (links) for (let n = 0; n < 10; n++) fs.symlinkSync(`m${n}/f${n}.ts`, join(root, `src/link${n}`))
  fs.writeFileSync(join(root, ".gitignore"), "node_modules/\n")
  fs.mkdirSync(join(root, "node_modules/.bin"), { recursive: true })
  for (let n = 0; n < files; n++) {
    if (n % 50 === 0) fs.mkdirSync(join(root, `node_modules/p${n / 50}`))
    fs.writeFileSync(join(root, `node_modules/p${Math.floor(n / 50)}/f${n}.js`), `module.exports = ${n}\n`)
  }
  if (links) fs.symlinkSync("../p0/f0.js", join(root, "node_modules/.bin/p0"))
}

const plain = (root: string, state: string): SyncFsLike => {
  const at = (path: string): string =>
    join(/^\/repo\/\.jj(?:\/|$)/.test(path) ? state : root, path.replace(/^\/repo\/?/, ""))
  const slice: Record<string, unknown> = {
    renameSync: (from: string, to: string) => fs.renameSync(at(from), at(to)),
    symlinkSync: (target: string, path: string) => fs.symlinkSync(target, at(path))
  }
  for (const name of ["open", "stat", "lstat", "mkdir", "readdir", "unlink", "rmdir", "readlink", "utimes"]) {
    slice[`${name}Sync`] = (path: string, ...rest: Array<any>) => (fs as any)[`${name}Sync`](at(path), ...rest)
  }
  for (const name of ["close", "read", "write", "fstat", "ftruncate", "futimes"]) {
    slice[`${name}Sync`] = (...args: Array<any>) => (fs as any)[`${name}Sync`](...args)
  }
  return slice as unknown as SyncFsLike
}

const make = (kind: Kind, root: string, state: string): Service => {
  if (kind === "A") return Effect.runSync(Effect.provide(Jj, NodeJj.layerAt(root)))
  if (kind === "B" || kind === "B0") {
    return BrowserJj.make({ fs: plain(root, state), wasm: WasmOnNode.engine(), root: "/repo" })
  }
  if (kind === "B+") return WasmOnNode.make(root, state)
  return EmbeddedJj.make({ root, stateDirectory: state })
}

/** Counts every call into `node:fs`, whoever makes it. */
const counter = { calls: 0 }
const countCalls = (): void => {
  for (const name of Object.keys(fsDefault).filter((key) => key.endsWith("Sync"))) {
    const original = (fsDefault as any)[name]
    ;(fsDefault as any)[name] = (...args: Array<unknown>) => {
      counter.calls++
      return original(...args)
    }
  }
  syncBuiltinESMExports()
}

const child = async (kind: Kind, root: string, state: string, files: number): Promise<void> => {
  const out: Record<string, unknown> = { kind }
  if (process.env.COUNT !== undefined) countCalls()
  let longest = 0, beat = performance.now(), ticking = true
  const tick = (): void => {
    const now = performance.now()
    longest = Math.max(longest, now - beat)
    beat = now
    if (ticking) setImmediate(tick)
  }
  tick()
  const jj = make(kind, root, state)
  const time = async <A>(name: string, effect: Effect.Effect<A, unknown>): Promise<A | undefined> => {
    await new Promise((resolve) => setTimeout(resolve, 5))
    longest = 0
    counter.calls = 0
    const start = performance.now()
    const result = await Effect.runPromise(
      Effect.match(effect, { onFailure: (failure) => ({ failure }), onSuccess: (value) => ({ value }) })
    )
    const ms = performance.now() - start
    await new Promise((resolve) => setImmediate(resolve))
    if ("failure" in result) {
      const { code, message } = result.failure as { readonly code: string; readonly message: string }
      out[name] = `${code}: ${message}`.slice(0, 160)
    } else out[name] = process.env.COUNT === undefined ? { ms, stall: longest } : { calls: counter.calls }
    return "value" in result ? result.value : undefined
  }
  const first = await time("cold", jj.snapshot())
  if (first !== undefined) {
    // Long enough for the stat caches to trust what they saw.
    await new Promise((resolve) => setTimeout(resolve, 2200))
    await time("settle", jj.snapshot())
    await time("no-op", jj.snapshot())
    const edit = (n: number, text: string): void => fs.appendFileSync(join(root, `src/m${n % 40}/f${n}.ts`), text)
    edit(1, "// one\n")
    await time("1 file", jj.snapshot())
    await time("diff", jj.diff(first.commitId, "@"))
    await time("restore 1", jj.restore(first.commitId))
    for (let n = 0; n < files; n += 10) edit(n, "// tenth\n")
    if (kind !== "B0") fs.unlinkSync(join(root, "src/link1"))
    fs.unlinkSync(join(root, `src/m${50 % 40}/f50.ts`))
    await time("10%", jj.snapshot())
    await time("restore 10%", jj.restore(first.commitId))
    out.executable = (fs.statSync(join(root, `src/m${50 % 40}/f50.ts`)).mode & 0o100) !== 0
    out.link = kind === "B0" ? "n/a" : fs.lstatSync(join(root, "src/link1")).isSymbolicLink()
    out.rssMb = Math.round(process.resourceUsage().maxRSS / 1024)
    const size = (path: string): number => {
      const stats = fs.statSync(path)
      if (!stats.isDirectory()) return stats.size
      return fs.readdirSync(path).reduce((sum, name) => sum + size(join(path, name)), 0)
    }
    out.storeKb = Math.round(size(state) / 1024)
  }
  ticking = false
  console.log(JSON.stringify(out))
}

const parent = (directory: string, files: number, rounds: number, kinds: ReadonlyArray<Kind>): void => {
  const raw = join(directory, "raw.json")
  const earlier = fs.existsSync(raw) ? JSON.parse(fs.readFileSync(raw, "utf8")) : { results: [], counts: undefined }
  const results: Array<any> = earlier.results, done = results.length / kinds.length
  const go = (kind: Kind, name: string, env: NodeJS.ProcessEnv): any => {
    const root = join(directory, kind === "B0" ? "checkout-without-links" : "checkout"), state = join(directory, name)
    if (!fs.existsSync(root)) checkout(root, files, kind !== "B0")
    fs.mkdirSync(state)
    const command = [fileURLToPath(import.meta.url), "--child", kind, root, state, `${files}`]
    const text = execFileSync(process.execPath, command, {
      encoding: "utf8",
      env: { ...process.env, ...env, NODE_NO_WARNINGS: "1" }
    })
    return { ...JSON.parse(text), load: loadavg()[0]!.toFixed(1) }
  }
  for (let round = done; round < done + rounds; round++) {
    for (let n = 0; n < kinds.length; n++) {
      const kind = kinds[(n + round) % kinds.length]!
      results.push(go(kind, `r${round}${kind}`, {}))
    }
  }
  const counts: Array<any> = earlier.counts ?? kinds.map((kind) => go(kind, `count${kind}`, { COUNT: "1" }))
  fs.writeFileSync(raw, JSON.stringify({ files, results, counts }, null, 1))
  const median = (values: Array<number>): number => values.sort((a, b) => a - b)[values.length >> 1]!
  for (const kind of kinds) {
    const mine = results.filter((result) => result.kind === kind), row: Array<string> = []
    for (const name of ["cold", "no-op", "1 file", "diff", "restore 1", "10%", "restore 10%"]) {
      const values = mine.map((result) => result[name])
      if (typeof values[0] === "string") row.push(`${name}: ${values[0]}`)
      else if (values[0] !== undefined) {
        const ms = values.map((value) => value.ms as number)
        const { calls } = counts.find((entry) => entry.kind === kind)[name]
        row.push(
          `${name}: ${median(ms).toFixed(0)} ms (${Math.min(...ms).toFixed(0)}-${Math.max(...ms).toFixed(0)}), stall `
            + `${median(values.map((value) => value.stall)).toFixed(0)} ms, ${calls} fs calls`
        )
      }
    }
    const { executable, link, rssMb, storeKb } = mine[0]
    console.log(`${kind}\n  ${row.join("\n  ")}`)
    console.log(`  after restore: executable ${executable}, link ${link}; rss ${rssMb} MB; store ${storeKb} KB`)
  }
  console.log(`load ${results.map((result) => result.load).join(" ")}`)
}

const [first, ...rest] = process.argv.slice(2) as [string, ...Array<string>]
if (first === "--child") await child(rest[0] as Kind, rest[1]!, rest[2]!, Number(rest[3]))
else parent(first, Number(rest[0] ?? 1000), Number(rest[1] ?? 5), (rest[2] ?? "A,B,B0,B+,C").split(",") as Array<Kind>)
