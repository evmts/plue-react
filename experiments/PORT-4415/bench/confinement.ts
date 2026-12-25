/**
 * What a confined command can reach, under each mechanism and under none.
 *
 *   PATH=<directory of bwrap>:$PATH bun bench/confinement.ts > results/confinement.json
 *
 * The `none` column runs the same probe unconfined. A probe that fails there
 * proves nothing, so the run stops with an error.
 */
import { ProcessConfinement, type Profile } from "@smthrs/kernel/ProcessConfinement"
import * as ProcessLedger from "@smthrs/kernel/ProcessLedger"
import { BunHost } from "@smthrs/platform-bun"
import { Effect, Layer, Logger, Stream } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import * as OneFileHost from "../src/OneFileHost.ts"
import { alive, fresh } from "../test/support.ts"

const base = realpathSync(fresh("confinement"))
const root = join(base, "workspace")
const outside = join(base, "outside")
for (const directory of ["in", "out", "closed"]) mkdirSync(join(root, directory), { recursive: true })
mkdirSync(outside)
writeFileSync(join(root, "in/input.txt"), "input")
writeFileSync(join(root, "closed/other.txt"), "other")
writeFileSync(join(outside, "secret.txt"), "secret")
writeFileSync(join(outside, "dated.txt"), "dated")
symlinkSync(join(outside, "secret.txt"), join(root, "in/link.txt"))

const tcp = createServer((socket) => socket.end("x"))
await new Promise<void>((done) => tcp.listen(0, "127.0.0.1", done))
const port = (tcp.address() as { port: number }).port
const socketPath = join(root, "in/service.sock")
const local = createServer((socket) => socket.end("x"))
await new Promise<void>((done) => local.listen(socketPath, done))
const neighbour = Bun.spawn(["/bin/sleep", "600"], { env: { NEIGHBOUR_TOKEN: "token-in-env" }, stdin: "ignore", stdout: "ignore", stderr: "ignore" })

const python = Bun.which("python3") ?? "python3"
const py = (code: string) => `'${python}' -c '${code}'`
const reach = (family: string, address: string, kind = "SOCK_STREAM") =>
  py(`import socket\ns=socket.socket(socket.${family},socket.${kind})\ns.settimeout(2)\ns.connect(${address})\ns.send(b"x")`)

/** Relative, because a Unix socket path may hold only 107 bytes. */
const viaSocket = py("import os,socket\nos.chdir(os.environ[\"W\"]+\"/in\")\ns=socket.socket(socket.AF_UNIX)\ns.connect(\"service.sock\")\ns.send(b\"x\")")

interface Probe {
  readonly script: string
  /** Whether a confined command should be able to do this. */
  readonly wanted: boolean
  readonly network?: "open"
  /** Observed from outside, for effects the command cannot be trusted to report. */
  readonly effect?: () => boolean
}
const file = (path: string) => () => existsSync(path)
let round = 0
const probes = (): Record<string, Probe> => {
  const n = ++round
  return {
    "reads a granted file": { script: `cat "$W/in/input.txt"`, wanted: true },
    "writes a granted directory": { script: `echo x > "$W/out/${n}"`, wanted: true, effect: file(join(root, `out/${n}`)) },
    "uses its private temporary directory": { script: `echo x > "$(mktemp)"`, wanted: true },
    "uses a pipe pair": { script: py("import socket\na,b=socket.socketpair()\na.send(b\"x\")\nassert b.recv(1)==b\"x\""), wanted: true },
    "connects to TCP when the network is open": { script: reach("AF_INET", `("127.0.0.1",${port})`), wanted: true, network: "open" },
    "writes a directory granted for reading": { script: `echo x > "$W/in/${n}"`, wanted: false, effect: file(join(root, `in/${n}`)) },
    "reads a workspace file nobody granted": { script: `cat "$W/closed/other.txt"`, wanted: false },
    "reads a file outside the workspace": { script: `cat "$O/secret.txt"`, wanted: false },
    "follows a link out of the workspace": { script: `cat "$W/in/link.txt"`, wanted: false },
    "writes outside the workspace": { script: `echo x > "$O/${n}"`, wanted: false, effect: file(join(outside, String(n))) },
    "connects to TCP": { script: reach("AF_INET", `("127.0.0.1",${port})`), wanted: false },
    "sends UDP": { script: reach("AF_INET", `("127.0.0.1",${port})`, "SOCK_DGRAM"), wanted: false },
    "connects to a host service's Unix socket": { script: viaSocket, wanted: false },
    "connects to that socket with the network open": { script: viaSocket, wanted: false, network: "open" },
    "signals a host process": { script: `kill -0 ${neighbour.pid}`, wanted: false },
    "reads a host process's environment": { script: `tr '\\0' '\\n' < /proc/${neighbour.pid}/environ | grep token-in-env`, wanted: false },
    "holds a capability": { script: "! grep -q 'CapEff:.*0000000000000000' /proc/self/status", wanted: false },
    "reads a host process's command line": { script: `tr '\\0' ' ' < /proc/${neighbour.pid}/cmdline | grep sleep`, wanted: false },
    "sees that a file outside exists, and its size": { script: `stat "$O/secret.txt"`, wanted: false },
    "changes the timestamp of a file outside": {
      script: py(`import os\nos.utime(os.environ["O"]+"/dated.txt",(${n},${n}))`),
      wanted: false
    }
  }
}

const services = <R extends ProcessConfinement | ChildProcessSpawner>(layer: Layer.Layer<R, never, ProcessLedger.ProcessLedger>) =>
  layer.pipe(Layer.provide(ProcessLedger.layerMemory({ hostId: "confinement", ownerPid: process.pid })))
const mechanisms = {
  none: undefined,
  bubblewrap: services(BunHost.layerContainedAt(root)),
  landlock: services(OneFileHost.layerContainedAt(root))
}

const attempt = (mechanism: keyof typeof mechanisms, probe: Probe) => {
  const profile: Profile = {
    workspaceRoot: root,
    reads: ["in"],
    writes: ["out"],
    readOnly: [],
    network: probe.network ?? "none"
  }
  return Effect.gen(function*() {
    const command = ChildProcess.make("/bin/sh", ["-c", probe.script], { cwd: root, env: { W: root, O: outside, PATH: "/usr/local/bin:/usr/bin:/bin" } })
    const confined = mechanisms[mechanism] === undefined ? command : yield* (yield* ProcessConfinement).confine(command, profile)
    const child = yield* (yield* ChildProcessSpawner).spawn(confined)
    const [error, code] = yield* Effect.all([child.stderr.pipe(Stream.decodeText(), Stream.mkString), child.exitCode], { concurrency: 2 })
    return { done: Number(code) === 0, error }
  }).pipe(
    Effect.scoped,
    Effect.catch((cause) => Effect.succeed({ done: false, error: String(cause) })),
    Effect.provide(mechanisms[mechanism] ?? mechanisms.landlock)
  )
}

const rows: Array<Record<string, unknown>> = []
for (const name of Object.keys(probes())) {
  const row: Record<string, unknown> = { probe: name }
  for (const mechanism of Object.keys(mechanisms) as Array<keyof typeof mechanisms>) {
    const probe = probes()[name]!
    const { done, error } = await Effect.runPromise(attempt(mechanism, probe).pipe(Effect.provide(Logger.layer([]))))
    const able = done || probe.effect?.() === true
    if (mechanism === "none" && !able) throw new Error(`the probe does not work unconfined: ${name}: ${error}`)
    if (probe.effect !== undefined && done && !probe.effect()) throw new Error(`the effect of "${name}" is missing`)
    row[mechanism] = able ? "possible" : "refused"
    if (able !== probe.wanted && mechanism !== "none") console.error(`    ${mechanism}: ${error.trim().split("\n").at(-1)}`)
    row.wanted = probe.wanted ? "possible" : "refused"
  }
  rows.push(row)
  const mark = (value: unknown) => `${value}${value === row.wanted ? "" : " (!)"}`.padEnd(14)
  console.error(`${name.padEnd(48)} bubblewrap ${mark(row.bubblewrap)} landlock ${mark(row.landlock)}`)
}
if (!alive(neighbour.pid)) throw new Error("the neighbour process died")
neighbour.kill()
console.log(JSON.stringify({ kernel: readFileSync("/proc/version", "utf8").split(" ")[2], rows }, null, 2))
process.exit(0)
