/**
 * std's own `edit`, unchanged, whose answer also says what it stranded.
 *
 * A session keeps the names it removed until nothing uses them, so an agent
 * partway through a rename reads what is left after each edit. `files: 0`
 * means no use the radar can see is left.
 */
import { Edit, type EditInput, type EditOutput, effect, type Effect as Fx, type Failed, type Services } from "./base.ts"
import { definitions, type Kind, lost, type Radar, type Stranded } from "./Stranded.ts"

const { Context, Effect, FileSystem } = effect
/** An edit never waits longer than this for its extra answer. */
const PATIENCE_MS = 5_000

type Report = Pick<Stranded, "name" | "uses" | "mentions" | "unattributed"> & { readonly files: number }

export type Output = EditOutput & {
  /** What still stands of the names this session removed. `files` counts every file with a use; `uses` is capped. */
  readonly stranded?: ReadonlyArray<Report>
  /** Present when the tree could not be checked, so silence is never mistaken for a clean result. */
  readonly unchecked?: true
}

export const session = (services: Services, radar: Radar) => {
  const fileSystem = Context.get(services, FileSystem.FileSystem)
  const textOf = (path: string): Fx<string | undefined> =>
    fileSystem.readFileString(path).pipe(Effect.orElseSucceed(() => undefined))
  /** Names removed and not yet cleared, by the file that defined them. */
  const open = new Map<string, Map<string, Kind>>()

  const check = (path: string, before: string | undefined): Fx<ReadonlyArray<Stranded>> =>
    Effect.gen(function*() {
      const now = yield* textOf(path)
      const kept = now === undefined ? new Map() : definitions(path, now)
      const names = new Map([...open.get(path) ?? [], ...lost(path, before, now)].filter(([name]) => !kept.has(name)))
      open.set(path, names)
      const stranded: Array<Stranded> = []
      for (const [file, names] of open) {
        const found = yield* radar.standing(file, file === path ? now : yield* textOf(file), names)
        // A name with no use left is told once more, for what only mentions it, and then closed.
        for (const name of [...names.keys()]) {
          if (!found.some((entry) => entry.name === name && entry.all.length > 0)) names.delete(name)
        }
        if (names.size === 0) open.delete(file)
        stranded.push(...found)
      }
      return stranded
    })

  return {
    edit: (input: EditInput): Fx<Output, Failed> =>
      Effect.gen(function*() {
        const before = yield* textOf(input.path)
        const output = yield* Edit.run(input).pipe(Effect.provide(services))
        const stranded = yield* check(input.path, before).pipe(
          Effect.timeoutOption(PATIENCE_MS),
          Effect.catchCause(() => Effect.succeed(effect.Option.none()))
        )
        if (stranded._tag === "None") return { ...output, unchecked: true }
        if (stranded.value.length === 0) return output
        return {
          ...output,
          stranded: stranded.value.map(({ all, mentions, name, unattributed, uses }) => (
            { name, files: all.length, uses, mentions, unattributed }
          ))
        }
      })
  }
}
