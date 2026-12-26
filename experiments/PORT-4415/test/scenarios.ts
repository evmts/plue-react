/**
 * What is still running after a command is over, for each way it can end.
 *
 * Each script starts processes that write their own pid, so a survivor is
 * counted from the outside and not from what the host believes.
 */
import { Effect, Exit } from "effect"
import * as ChildProcess from "effect/process/ChildProcess"
import { ChildProcessSpawner } from "effect/process/ChildProcessSpawner"
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { alive, childrenOf, fresh, type HostName, onHost, pidIn, until } from "./support.ts"

/** Writes its pid to `$1/NAME.pid`, then sleeps far longer than any test. */
const sleeper = (name: string) => `echo $$ > "$1/${name}.pid"; exec sleep 300`
const background = `sh -c '${sleeper("background")}' sh "$1" &`
/** Leaves the command's group and session, as a daemon does. */
const daemon = `setsid sh -c '${sleeper("daemon")}' sh "$1" &`
const stubborn = `setsid sh -c 'trap "" TERM; ${sleeper("daemon")}' sh "$1" &`
const wait = (name: string) => `while [ ! -s "$1/${name}.pid" ]; do sleep 0.01; done`
const stay = `echo $$ > "$1/command.pid"; sleep 300; :`

export interface Seen {
  /** Names of processes still running once the host had its chance. */
  readonly survivors: ReadonlyArray<string>
  /** Whether the host told its caller that cleanup succeeded. */
  readonly reported: "clean" | "failed" | "host killed"
}

const settle = async (directory: string, reported: Seen["reported"]): Promise<Seen> => {
  const running = () =>
    readdirSync(directory).filter((name) => name.endsWith(".pid")).map((name) => ({
      name: name.slice(0, -4),
      pid: Number(readFileSync(join(directory, name), "utf8"))
    })).filter(({ pid }) => pid > 1 && alive(pid))
  await until(() => running().length === 0, 4_000).catch(() => undefined)
  const left = running()
  // These are this scenario's own processes; the host has already given up on them.
  for (const { pid } of left) process.kill(pid, "SIGKILL")
  return { survivors: left.map(({ name }) => name).sort(), reported }
}

const inProcess = (
  script: string,
  act: (pid: number, directory: string) => Promise<"exit" | "close">
) =>
async (host: HostName): Promise<Seen> => {
  const directory = fresh(`scenario-${host}`)
  const outcome = await onHost(host, () =>
    Effect.gen(function*() {
      const child = yield* (yield* ChildProcessSpawner).spawn(
        ChildProcess.make("/bin/sh", ["-c", script, "sh", directory], { stdout: "ignore", stderr: "ignore" })
      )
      if ((yield* Effect.promise(() => act(Number(child.pid), directory))) === "exit") yield* Effect.exit(child.exitCode)
    }).pipe(Effect.scoped, Effect.exit)).then(Exit.isSuccess, () => false)
  return settle(directory, outcome ? "clean" : "failed")
}

const killedHost = (
  script: string,
  ready: string,
  also: (owner: number) => ReadonlyArray<number> = () => []
) =>
async (host: HostName): Promise<Seen> => {
  const directory = fresh(`scenario-${host}`)
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "host-process.ts"), host, script, directory], {
    stdout: "pipe",
    stderr: "inherit",
    env: { ...process.env }
  })
  const line = new TextDecoder().decode((await child.stdout.getReader().read()).value)
  const owner = Number(/owner (\d+)/.exec(line)?.[1])
  await pidIn(join(directory, `${ready}.pid`))
  const others = also(owner)
  child.kill("SIGKILL")
  for (const pid of others) process.kill(pid, "SIGKILL")
  await child.exited
  return settle(directory, "host killed")
}

const natural = async () => "exit" as const
const stopOnce = (name: string) => async (_: number, directory: string) => {
  await pidIn(join(directory, `${name}.pid`))
  return "close" as const
}

export const scenarios: Readonly<Record<string, (host: HostName) => Promise<Seen>>> = {
  "exits, leaving a background child": inProcess(`${background} ${wait("background")}`, natural),
  "exits, leaving a daemon": inProcess(`${daemon} ${wait("daemon")}`, natural),
  "exits, leaving a daemon that ignores SIGTERM": inProcess(`${stubborn} ${wait("daemon")}`, natural),
  "is stopped while a daemon runs": inProcess(`${daemon} ${wait("daemon")}; ${stay}`, stopOnce("command")),
  "is stopped while starting many daemons": inProcess(
    `i=0; while [ $i -lt 150 ]; do i=$((i+1)); setsid sh -c 'echo $$ > "$1/d$2.pid"; exec sleep 300' sh "$1" $i & ` +
      `[ $i = 40 ] && echo $$ > "$1/command.pid"; done; sleep 300; :`,
    stopOnce("command")
  ),
  "loses its host to SIGKILL": killedHost(`${background} ${wait("background")}; ${stay}`, "command"),
  "loses its host to SIGKILL while a daemon runs": killedHost(`${daemon} ${wait("daemon")}; ${stay}`, "command"),
  "loses its owner process to SIGKILL": inProcess(`${daemon} ${wait("daemon")}; ${stay}`, async (pid, directory) => {
    await pidIn(join(directory, "command.pid"))
    process.kill(pid, "SIGKILL")
    return "exit"
  }),
  "loses its owner's helper to SIGKILL": inProcess(`${daemon} ${wait("daemon")}; ${stay}`, async (pid, directory) => {
    const command = await pidIn(join(directory, "command.pid"))
    // Whichever process stands between the owner and the command on this host.
    const helper = childrenOf(pid).find((child) => child !== command)
    if (helper !== undefined) process.kill(helper, "SIGKILL")
    // The published host carries on without its helper, so the caller stops the command.
    return "close"
  }),
  "loses host and owner together": killedHost(`${daemon} ${wait("daemon")}; ${stay}`, "command", (owner) => [owner])
}
