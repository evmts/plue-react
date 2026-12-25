/** Loads one prepared copy of the harness; see ../prepare.mjs. */
import { prepare } from "../prepare.mjs"

const modules = async (arm: "original" | "overlap") => {
  const at = (name: string) => import(new URL(`../.work/${arm}/src/${name}.ts`, import.meta.url).href)
  const [AgentEvent, Cell, CellTurn, ContextWindow, EngineLike, HarnessError, Sandbox, Steering, ZembedSandbox] =
    await Promise.all([
      at("AgentEvent"),
      at("Cell"),
      at("CellTurn"),
      at("ContextWindow"),
      at("EngineLike"),
      at("HarnessError"),
      at("Sandbox"),
      at("Steering"),
      at("ZembedSandbox")
    ])
  return {
    AgentEvent: AgentEvent as typeof import("@smthrs/harness/AgentEvent"),
    Cell: Cell as typeof import("@smthrs/harness/Cell"),
    CellTurn: CellTurn as typeof import("@smthrs/harness/CellTurn"),
    ContextWindow: ContextWindow as typeof import("@smthrs/harness/ContextWindow"),
    EngineLike: EngineLike as typeof import("@smthrs/harness/EngineLike"),
    HarnessError: HarnessError as typeof import("@smthrs/harness/HarnessError"),
    Sandbox: Sandbox as typeof import("@smthrs/harness/Sandbox") & {
      /** Present only in the copy `current-stack/overlap.patch` was applied to. */
      readonly Overlap?: import("effect").Context.Reference<((issued: ReadonlyArray<never>) => void) | undefined>
    },
    Steering: Steering as typeof import("@smthrs/harness/Steering"),
    ZembedSandbox: ZembedSandbox as typeof import("@smthrs/harness/ZembedSandbox")
  }
}

prepare()

/** The checkout's own harness, unchanged. */
export const original = await modules("original")
/** The same harness with `current-stack/overlap.patch`. */
export const overlap = await modules("overlap")

/** One loaded copy of the harness. */
export type Loaded = typeof original
