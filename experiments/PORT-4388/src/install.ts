/**
 * Takes a plugin from manifest to a drawable list, through the package's own
 * unmodified loader. The loader already admits `blocks` as opaque JSON from
 * every tier; this adds the check it leaves out, and refuses in its words.
 */
import { check, type Problem, type Program, type RowSchema } from "./program.ts"

/** A view as `Load.load` folds it, as far as this needs it. */
export interface LoadedView {
  readonly id: string
  readonly plugin: string
  readonly title: string
  readonly tier: string
  readonly reads?: ReadonlyArray<string>
  readonly render: { readonly kind: string; readonly blocks?: ReadonlyArray<unknown> }
}

/** A list that can be drawn. */
export interface Installed {
  readonly view: LoadedView
  readonly program: Program
  readonly schema: RowSchema
}

/** A view that cannot be drawn: every problem, in the shape of the package's `Refusal`. */
export interface Refused {
  readonly plugin: string
  readonly reason: "invalid"
  readonly problems: ReadonlyArray<Problem>
}

/** Checks every `blocks` view the loader kept. */
export const install = (
  views: ReadonlyArray<LoadedView>,
  queries: ReadonlyMap<string, unknown>
): { readonly installed: ReadonlyArray<Installed>; readonly refused: ReadonlyArray<Refused> } => {
  const installed: Array<Installed> = []
  const refused: Array<Refused> = []
  const positions = new Map<string, number>()
  for (const view of views) {
    const position = positions.get(view.plugin) ?? 0
    positions.set(view.plugin, position + 1)
    if (view.render.kind !== "blocks") continue
    const at = `contributes.views[${position}].render.blocks`
    const blocks = view.render.blocks ?? []
    const schemaOf = (query: string) => queries.get(query) as RowSchema | undefined
    const problems =
      blocks.length === 1
        ? check(blocks[0], view.reads ?? [], schemaOf).map(({ detail, path }) => ({
            path: `${at}[0]${path === "" ? "" : `.${path}`}`,
            detail
          }))
        : [{ path: at, detail: "is one list" }]
    if (problems.length > 0) refused.push({ plugin: view.plugin, reason: "invalid", problems })
    else {
      const program = blocks[0] as Program
      installed.push({ view, program, schema: schemaOf(program.query)! })
    }
  }
  return { installed, refused }
}
