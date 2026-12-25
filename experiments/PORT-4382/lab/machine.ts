/**
 * A fake sandbox machine: files in memory, commands that are functions, and a
 * wait on every request.
 *
 * Every answer names the version of what it read, so an answer taken at the
 * wrong moment is a different answer and shows up in the journal.
 */
import * as Descriptor from "@smthrs/registry/Descriptor"
import { Effect, Exit, Option } from "effect"
import type * as Time from "./time.ts"

/** Milliseconds one request takes, by flow, and how many the machine serves at once. */
export interface Latency {
  readonly read: number
  readonly search: number
  readonly write: number
  readonly bash: number
  /** Requests the machine works on at the same time; the rest queue. */
  readonly parallel: number
}

/**
 * A remote sandbox behind an exec API.
 *
 * read 2.9 s, write path 5.5 s and the 2.3 s floor per exec are the numbers in
 * the repository's harness-frontier evaluation after its batching work.
 */
export const remote: Latency = { read: 2900, search: 2300, write: 5500, bash: 2300, parallel: 16 }
/** The same machine, close by: a container on the developer's own computer. */
export const nearby: Latency = { read: 120, search: 120, write: 200, bash: 300, parallel: 16 }
/** No wait at all: what is left is the harness's own work. */
export const instant: Latency = { read: 0, search: 0, write: 0, bash: 0, parallel: 1024 }

/** What a fake command does beyond taking time. */
export interface Command {
  /** Full-scale milliseconds on top of the exec floor. */
  readonly ms?: number
  /** Paths it rewrites; `*` rewrites every file. */
  readonly writes?: ReadonlyArray<string>
}

const flow = (
  name: string,
  effects: Pick<Descriptor.FlowDescriptor["effects"], "tier" | "mode" | "writes">
): Descriptor.FlowDescriptor =>
  new Descriptor.FlowDescriptor({
    name,
    description: `The ${name} flow.`,
    body: new Descriptor.BodyRefModule({ path: `/lab/${name}.ts` }),
    input: new Descriptor.SchemaRefNone(),
    output: new Descriptor.SchemaRefNone(),
    model: Option.none(),
    flows: [],
    capabilities: [],
    effects: { reads: effects.mode === "hermetic" ? ["/**"] : [], onConflict: "serialize", ...effects },
    placement: Option.none(),
    modelInvocable: true,
    path: `/lab/${name}`,
    frontmatter: {},
    provenance: new Descriptor.Provenance({ source: "lab", root: "/lab" })
  })

/**
 * The declarations `@smthrs/std` gives these flows, and what
 * `StandardFlows.filesystem(…, { remote: true })` makes of the tiers.
 */
export const flows = (remoteTree: boolean, pureCommands = false): ReadonlyArray<Descriptor.FlowDescriptor> => {
  const read = { tier: remoteTree ? "irreversible" : "sealed", mode: "hermetic", writes: [] } as const
  const write = { tier: remoteTree ? "irreversible" : "compensable", mode: "hermetic", writes: ["/**"] } as const
  const command = pureCommands ? read : { tier: "irreversible", mode: "expected", writes: [] } as const
  return [
    flow("read", read),
    flow("grep", read),
    flow("glob", read),
    flow("ls", read),
    flow("edit", write),
    flow("write", write),
    flow("apply_patch", write),
    flow("bash", command),
    flow("test", command)
  ]
}

/** One request the machine served. */
export interface Served {
  readonly flow: string
  readonly json: string
  readonly startedAt: number
  finishedAt: number | undefined
  /** Interrupted before it answered. */
  abandoned: boolean
  readonly early: boolean
}

/** Starts a fake machine. */
export const make = (options: {
  readonly latency: Latency
  readonly time: Time.Time
  readonly commands?: Readonly<Record<string, Command>>
  /** Whether bash reports the `mutated` flag. */
  readonly measured?: boolean
  readonly files?: Readonly<Record<string, string>>
}) => {
  const { latency, time } = options
  const versions = new Map<string, number>()
  const known = new Map(Object.entries(options.files ?? {}))
  let every = 0
  let writes = 0
  let active = 0
  const line: Array<() => void> = []
  const served: Array<Served> = []
  /** Calls that must fail once in the typed channel, by JSON input. */
  const refusals = new Map<string, unknown>()

  const version = (path: string) => `${every}.${versions.get(path) ?? 0}`
  const touch = (path: string) => {
    writes++
    if (path === "*") every++
    else versions.set(path, (versions.get(path) ?? 0) + 1)
  }
  /** Waits at one of the machine's slots; an interrupted request frees its slot. */
  const wait = (ms: number) =>
    Effect.acquireUseRelease(
      Effect.callback<void>((resume) => {
        const enter = () => {
          active++
          resume(Effect.void)
        }
        if (active < latency.parallel) return enter()
        line.push(enter)
        return Effect.sync(() => {
          const at = line.indexOf(enter)
          if (at >= 0) line.splice(at, 1)
        })
      }),
      () => ms === 0 ? Effect.void : time.sleep(ms),
      () =>
        Effect.sync(() => {
          active--
          line.shift()?.()
        })
    )

  const answer = (name: string, input: Readonly<Record<string, unknown>>): Effect.Effect<unknown> => {
    const path = String(input.path ?? ".")
    switch (name) {
      case "read":
        return Effect.map(wait(latency.read), () => ({
          path,
          content: known.get(path) ?? `def ${path.replace(/\W+/g, "_")}(self):\n    return ${JSON.stringify(version(path))}\n`,
          version: version(path),
          startLine: 1,
          totalLines: 2
        }))
      case "grep":
      case "glob":
      case "ls":
        return Effect.map(wait(latency.search), () => ({
          matches: [...known.keys()].filter((file) => path === "." || file.startsWith(path))
            .map((file) => ({ file, line: 1, text: String(input.pattern ?? "") })),
          at: `${every}.${writes}`
        }))
      case "edit":
      case "write":
      case "apply_patch":
        return Effect.map(wait(latency.write), () => {
          touch(path)
          return { path, version: version(path) }
        })
      default: {
        const command = options.commands?.[String(input.command ?? input.script ?? name)] ?? {}
        return Effect.map(wait(latency.bash + (command.ms ?? 0)), () => {
          for (const file of command.writes ?? []) touch(file)
          return {
            exitCode: 0,
            stdout: `ran at ${every}.${writes}`,
            stderr: "",
            ...(options.measured === true ? { mutated: (command.writes ?? []).length > 0 } : {})
          }
        })
      }
    }
  }

  return {
    served,
    refusals,
    /** Somebody who is not the run edits a file. */
    outsider: (path: string) => touch(path),
    /** The workspace digest a host would measure. */
    digest: () => `tree-${every}-${writes}`,
    /** Serves one flow call. */
    serve: (name: string, input: unknown, early: boolean): Effect.Effect<unknown> =>
      Effect.suspend(() => {
        const entry: Served = {
          flow: name,
          json: JSON.stringify(input),
          startedAt: time.now(),
          finishedAt: undefined,
          abandoned: false,
          early
        }
        served.push(entry)
        return Effect.onExit(answer(name, (input ?? {}) as Record<string, unknown>), (exit) =>
          Effect.sync(() => {
            entry.finishedAt = time.now()
            entry.abandoned = Exit.isFailure(exit)
          }))
      })
  }
}

/** A running fake machine. */
export type Machine = ReturnType<typeof make>

/**
 * Holds a reply open until the machine has been idle for a while. The plain
 * arm asks for nothing during a reply, so it only waits; on the runahead arm
 * every reading the reply gives away has come back, however busy the computer
 * running these tests is.
 */
export const idle = (machine: Machine) => async () => {
  for (let quiet = 0, seen = -1; quiet < 15; quiet++) {
    if (machine.served.length !== seen || machine.served.some((request) => request.finishedAt === undefined)) quiet = 0
    seen = machine.served.length
    await new Promise((resolve) => setTimeout(resolve, 4))
  }
}
