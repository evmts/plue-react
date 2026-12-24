import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Text = Schema.String.check(Schema.isMaxLength(200), Schema.isPattern(/^[^\s\p{C}](?:[^\p{C}\p{Zl}\p{Zp}]*[^\s\p{C}])?$/u))
const whole = (minimum: number, maximum: number) => Schema.Int.check(Schema.isBetween({ minimum, maximum }))
// Pixels are row-major RGBA, 8 hex digits each, exactly as a canvas crop reads.
const Image = Schema.Struct({
  revision: Text, width: whole(1, 512), height: whole(1, 512),
  rgba: Schema.String.check(Schema.isMaxLength(7000), Schema.isPattern(/^(?:[0-9a-fA-F]{8})+$/))
})
export const Data = Schema.Struct({
  baselineRevision: Text, candidateRevision: Text,
  channelTolerance: whole(0, 32), maxChangedBps: whole(0, 500),
  screens: Schema.Array(Schema.Struct({ name: Text, baseline: Image, candidate: Image }))
    .check(Schema.isMinLength(1), Schema.isMaxLength(20))
})
const percent = (changed: number, total: number) => (changed / total * 100).toFixed(2) + "%"

export function assess(data: typeof Data.Type) {
  const sameRevision = data.baselineRevision === data.candidateRevision
  const screens = data.screens.map(({ name, baseline, candidate }) => {
    const reasons: string[] = []
    if (sameRevision) reasons.push("baseline and candidate name the same revision")
    if (data.screens.filter(screen => screen.name === name).length > 1) reasons.push("screen name is duplicated")
    if (baseline.revision !== data.baselineRevision) reasons.push("baseline is from " + baseline.revision + ", expected " + data.baselineRevision)
    if (candidate.revision !== data.candidateRevision) reasons.push("candidate is from " + candidate.revision + ", expected " + data.candidateRevision)
    for (const [label, image] of [["baseline", baseline], ["candidate", candidate]] as const) {
      const expected = image.width * image.height
      if (image.rgba.length !== expected * 8) reasons.push(label + " has " + image.rgba.length / 8 + " pixels, expected " + expected)
    }
    if (baseline.width !== candidate.width || baseline.height !== candidate.height) {
      reasons.push("size changed from " + baseline.width + "×" + baseline.height + " to " + candidate.width + "×" + candidate.height)
    }
    if (reasons.length) return { name, decision: "blocked" as const, reasons }
    const total = baseline.width * baseline.height
    let changed = 0, largest = 0, left = baseline.width, top = baseline.height, right = -1, bottom = -1
    for (let pixel = 0; pixel < total; pixel++) {
      let delta = 0
      for (let at = pixel * 8; at < pixel * 8 + 8; at += 2) {
        delta = Math.max(delta, Math.abs(parseInt(baseline.rgba.slice(at, at + 2), 16) - parseInt(candidate.rgba.slice(at, at + 2), 16)))
      }
      largest = Math.max(largest, delta)
      if (delta <= data.channelTolerance) continue
      changed++
      const x = pixel % baseline.width, y = Math.floor(pixel / baseline.width)
      left = Math.min(left, x)
      right = Math.max(right, x)
      top = Math.min(top, y)
      bottom = Math.max(bottom, y)
    }
    const over = changed * 10000 > data.maxChangedBps * total
    if (over) reasons.push(percent(changed, total) + " changed; limit is " + data.maxChangedBps / 100 + "%")
    return {
      name, decision: over ? "regressed" as const : "within-threshold" as const, reasons, changed, total, largest,
      box: changed ? { x: left, y: top, width: right - left + 1, height: bottom - top + 1 } : undefined
    }
  })
  const decision = screens.some(screen => screen.decision === "blocked") ? "blocked" as const
    : screens.some(screen => screen.decision === "regressed") ? "regressed" as const : "within-threshold" as const
  return { decision, screens }
}

export function evaluate(data: typeof Data.Type) {
  const { decision, screens } = assess(data)
  const title = { blocked: "Blocked", regressed: "Visual change needs review", "within-threshold": "Within threshold" }[decision]
  return [
    title + " · " + data.candidateRevision + " vs " + data.baselineRevision,
    ...screens.map(screen => screen.decision === "blocked"
      ? screen.name + " · not compared · " + screen.reasons.join("; ")
      : [screen.name, screen.changed + " of " + screen.total + " pixels changed (" + percent(screen.changed, screen.total) + ")",
        "largest channel change " + screen.largest,
        ...(screen.box ? ["at x " + screen.box.x + ", y " + screen.box.y + ", " + screen.box.width + "×" + screen.box.height] : []),
        ...(screen.decision === "regressed" ? ["over limit"] : [])].join(" · ")),
    decision === "blocked" ? "Next: recapture the blocked screens. Baselines are unchanged."
      : "Next: a person accepts or rejects the candidate. Baselines are unchanged."
  ].join("\n")
}

export const { flow, trigger, layer, run } = researchFlow("visual-regressions", "Visual regression check", Data, evaluate)
export default flow
