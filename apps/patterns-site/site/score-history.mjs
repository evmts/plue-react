// Scores of real runs, for the trend on an evaluation. Numbers only: no input,
// output or evidence leaves the run record.
import { readVerdict } from "./checks.mjs"
import { scored } from "./conditions.mjs"
import { walk } from "./flow.mjs"

const storageKey = "smithers.flows.scores.v1"
const maxPoints = 20, maxSeries = 60

function load() {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey))
    return Array.isArray(saved) ? saved.filter(item => typeof item?.id === "string" && Array.isArray(item.points)) : []
  } catch { return [] }
}
// Evaluations that share a name are told apart by their order in the flow.
function identity(family, flow, step) {
  const twins = [...walk(flow.steps)].filter(item => scored(item) && item.name === step.name), index = twins.indexOf(step)
  return index < 0 ? undefined : JSON.stringify([family, step.name, index])
}

export function recordScore(family, flow, step, text, at = Date.now()) {
  const result = readVerdict(text), id = identity(family, flow, step)
  if (!result || !id) return
  const all = load()
  const series = all.find(item => item.id === id) ?? { id, points: [] }
  series.points = [...series.points, { score: result.score, passed: result.passed, at }].slice(-maxPoints)
  try {
    localStorage.setItem(storageKey, JSON.stringify([series, ...all.filter(item => item !== series)].slice(0, maxSeries)))
  } catch { /* A trend is optional. The run record still has the score. */ }
}

export const scoresFor = (family, flow, step) => (load().find(item => item.id === identity(family, flow, step))?.points ?? [])
  .filter(point => Number.isInteger(point?.score) && point.score >= 0 && point.score <= 100)

export function trend(points, threshold) {
  if (!points.length) return ""
  const last = points.at(-1), w = 46, y = score => 19 - score * .18
  const line = points.map((point, i) => `${i ? "L" : "M"}${(points.length === 1 ? w : i * w / (points.length - 1)).toFixed(1)} ${y(point.score).toFixed(1)}`).join("")
  const target = /^\d{1,3}$/.test(threshold) && Number(threshold) <= 100 ? `<path class="trend-mark" d="M0 ${y(Number(threshold))}H${w}"/>` : ""
  const label = `Last score ${last.score}, ${last.passed ? "passed" : "failed"}. ${points.length} ${points.length === 1 ? "run" : "runs"}.`
  return `<span class="trend" role="img" aria-label="${label}" title="${label}">${points.length > 1
    ? `<svg width="${w}" height="20" viewBox="0 0 ${w} 20" aria-hidden="true">${target}<path d="${line}"/></svg>` : ""}<b>${last.score}</b></span>`
}
