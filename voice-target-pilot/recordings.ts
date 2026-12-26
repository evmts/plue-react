/** Decode JSON Lines recordings strictly: IDs, times and labels only. Extra fields are refused, so audio and
 * transcripts cannot slip in. */
import type { Recording } from "./replay.ts"

type Json = Record<string, unknown>
const fail = (line: number, why: string): never => {
  throw new Error(`line ${line}: ${why}`)
}

export const decode = (text: string): ReadonlyArray<Recording> => {
  const seen = new Set<string>()
  return text.split("\n").flatMap((raw, index) => {
    const line = index + 1
    if (raw.trim() === "") return []
    const object = (value: unknown, keys: ReadonlyArray<string>, where: string): Json => {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(line, `${where} must be an object`)
      for (const key of Object.keys(value)) if (!keys.includes(key)) fail(line, `${where} has unknown field ${key}`)
      for (const key of keys) if (!Object.hasOwn(value, key)) fail(line, `${where} needs ${key}`)
      return value as Json
    }
    const string = (value: unknown, where: string): string =>
      typeof value === "string" && value.length > 0 && value.length <= 200 ? value : fail(line, `${where} must be a short string`)
    const integer = (value: unknown, where: string): number =>
      Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : fail(line, `${where} must be a non-negative integer`)
    const list = (value: unknown, where: string): ReadonlyArray<unknown> =>
      Array.isArray(value) ? value : fail(line, `${where} must be a list`)
    const target = (value: unknown): string => {
      const it = object(value, ["id", "name", "revision"], "target")
      string(it["name"], "target.name")
      integer(it["revision"], "target.revision")
      return string(it["id"], "target.id")
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return fail(line, "is not JSON")
    }
    const it = object(parsed, ["id", "provenance", "reference", "speechStartMs", "speechEndMs", "dispatchMs", "initial", "events", "intendedId"], "recording")
    const id = string(it["id"], "id")
    if (seen.has(id)) fail(line, `repeats recording ${id}`)
    seen.add(id)
    if (it["provenance"] !== "synthetic" && it["provenance"] !== "consented-human") fail(line, "provenance must be synthetic or consented-human")

    const reference = it["reference"] as Json | null
    switch (reference?.["kind"]) {
      case "focused": object(reference, ["kind"], "reference"); break
      case "named": string(object(reference, ["kind", "name"], "reference")["name"], "reference.name"); break
      case "ordinal": integer(object(reference, ["kind", "index"], "reference")["index"], "reference.index"); break
      default: fail(line, "reference.kind must be focused, named or ordinal")
    }

    const start = integer(it["speechStartMs"], "speechStartMs")
    const end = integer(it["speechEndMs"], "speechEndMs")
    const dispatch = integer(it["dispatchMs"], "dispatchMs")
    if (!(start <= end && end <= dispatch)) fail(line, "times must run speech start, speech end, dispatch")

    const initial = object(it["initial"], ["targets", "focusedId"], "initial")
    const everOpen = new Set<string>()
    const open = new Set<string>()
    const add = (value: unknown) => {
      const targetId = target(value)
      if (everOpen.has(targetId)) fail(line, `reuses target ID ${targetId}`)
      everOpen.add(targetId)
      open.add(targetId)
    }
    for (const value of list(initial["targets"], "initial.targets")) add(value)
    const known = (value: unknown, where: string): string => {
      const targetId = string(value, where)
      return open.has(targetId) ? targetId : fail(line, `${where} names no open target`)
    }
    known(initial["focusedId"], "initial.focusedId")

    let last = 0
    for (const value of list(it["events"], "events")) {
      const event = value as Json | null
      const atMs = integer(event?.["atMs"], "event.atMs")
      if (atMs < last) fail(line, "events must be in time order")
      last = atMs
      switch (event!["type"]) {
        case "focus":
          object(event, ["atMs", "type", "by", "targetId"], "event")
          if (event!["by"] !== "human" && event!["by"] !== "system") fail(line, "focus.by must be human or system")
          known(event!["targetId"], "event.targetId")
          break
        case "order": {
          object(event, ["atMs", "type", "ids"], "event")
          const ids = list(event!["ids"], "order.ids").map((entry) => known(entry, "order.ids"))
          if (ids.length !== open.size || new Set(ids).size !== open.size) fail(line, "order.ids must list each open target once")
          break
        }
        case "names": {
          object(event, ["atMs", "type", "names"], "event")
          const names = event!["names"]
          if (typeof names !== "object" || names === null || Array.isArray(names)) return fail(line, "names must be an object")
          for (const [targetId, name] of Object.entries(names)) {
            known(targetId, "names")
            string(name, "names")
          }
          break
        }
        case "revise":
        case "append":
        case "close":
          object(event, ["atMs", "type", "targetId"], "event")
          known(event!["targetId"], "event.targetId")
          if (event!["type"] === "close") open.delete(event!["targetId"] as string)
          break
        case "open":
          object(event, ["atMs", "type", "target"], "event")
          add(event!["target"])
          break
        default:
          fail(line, "event.type is unknown")
      }
    }
    if (!everOpen.has(string(it["intendedId"], "intendedId"))) fail(line, "intendedId names no target")
    return [parsed as Recording]
  })
}
