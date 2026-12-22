/**
 * Human and machine rendering for `Why` diagnoses.
 * @since 1.0.0
 */

import type { Diagnosis, DownstreamNode, PlanIdentity, SingleRunDiagnosis, StepDiff } from "./Why.ts"

const planLabel = (identity: PlanIdentity): string => {
  switch (identity) {
    case "unchanged":
      return "unchanged"
    case "changed":
      return "changed"
    case "unknown":
      return "unknown (no plan digest available)"
  }
}

const diffLabel = (d: StepDiff): string => {
  switch (d.kind) {
    case "invalidated":
      return "invalidated (inputs changed)"
    case "step_key_changed":
      return "step key changed"
    case "cache_decision_changed":
      return "cache decision changed"
    case "only_in_target":
      return "only observed in target"
    case "only_in_base":
      return "only observed in base"
    case "outcome_changed":
      return "outcome changed"
    case "execution_digest_changed":
      return "execution digest changed"
    default:
      return d.kind
  }
}

const diffDetail = (d: StepDiff): string => {
  const parts: Array<string> = []
  if (d.baseOutcome !== undefined && d.targetOutcome !== undefined) {
    parts.push(`${d.baseOutcome} -> ${d.targetOutcome}`)
  }
  if (d.baseCacheTag !== undefined && d.targetCacheTag !== undefined) {
    parts.push(`cache: ${d.baseCacheTag} -> ${d.targetCacheTag}`)
  }
  if (d.baseSequence !== undefined && d.targetSequence !== undefined && d.baseSequence !== d.targetSequence) {
    parts.push(`seq: ${d.baseSequence} -> ${d.targetSequence}`)
  }
  return parts.join("  ")
}

const downstreamLine = (nodes: ReadonlyArray<DownstreamNode>): string => {
  const shown = nodes.slice(0, 10)
  const parts = shown.map((n) => {
    const outcome = n.observedOutcome !== undefined ? `(${n.observedOutcome})` : ""
    const path = n.dependencyPath.length > 2 ? ` via ${n.dependencyPath.slice(1, -1).join(" -> ")}` : ""
    return `${n.nodeId}${outcome}${path}`
  })
  const suffix = nodes.length > 10 ? ` (+${nodes.length - 10})` : ""
  return parts.join(", ") + suffix
}

/**
 * Render a comparison diagnosis as human-readable text.
 * @category rendering
 * @since 1.0.0
 */
export const render = (d: Diagnosis): string => {
  const lines: Array<string> = []
  const label = (name: string): string => name.padEnd(12)
  lines.push(`${label("Question")}${d.question}`)
  lines.push(`${label("Base")}${d.baseRunId}`)
  lines.push(`${label("Target")}${d.targetRunId}`)
  lines.push(`${label("Flow")}${d.flowId}`)
  lines.push(`${label("Summary")}${d.summary}`)
  lines.push(`${label("Plan")}${planLabel(d.planIdentity)}`)
  if (d.earliest !== undefined) {
    const e = d.earliest
    lines.push(
      `${label("Earliest")}${diffLabel(e)} at ${e.nodeId}${
        e.targetSequence !== undefined ? ` (seq ${e.targetSequence})` : ""
      }`
    )
    const detail = diffDetail(e)
    if (detail.length > 0) lines.push(`${label("")}${detail}`)
  }
  if (d.downstream.length > 0) {
    lines.push(`${label("Downstream")}${downstreamLine(d.downstream)}`)
  }
  const targetCache = d.targetSteps.filter((s) => s.cacheTag !== undefined)
  if (targetCache.length > 0) {
    lines.push(
      `${label("Cache")}${
        targetCache.map((s) => `${s.nodeId}:${s.cacheTag}${s.cacheSequence !== undefined ? `@${s.cacheSequence}` : ""}`)
          .join(", ")
      }`
    )
  }
  if (d.diffs.length > 0) {
    lines.push("")
    for (const diff of d.diffs) {
      const detail = diffDetail(diff)
      lines.push(
        `  ${diffLabel(diff).padEnd(30)} ${diff.nodeId}${detail.length > 0 ? `  ${detail}` : ""}${
          diff.targetSequence !== undefined ? `  seq:${diff.targetSequence}` : ""
        }`
      )
    }
  }
  if (d.gaps.length > 0) {
    lines.push("")
    for (const gap of d.gaps) lines.push(`  gap: ${gap}`)
  }
  return lines.join("\n")
}

/**
 * Render a single-run diagnosis as human-readable text.
 * @category rendering
 * @since 1.0.0
 */
export const renderSingle = (d: SingleRunDiagnosis): string => {
  const lines: Array<string> = []
  const label = (name: string): string => name.padEnd(12)
  lines.push(`${label("Question")}${d.question}`)
  lines.push(`${label("Run")}${d.runId}`)
  lines.push(`${label("Flow")}${d.flowId}`)
  lines.push(`${label("Summary")}${d.summary}`)
  if (d.evidence.length > 0) {
    lines.push("")
    for (const e of d.evidence) lines.push(`  ${e.key.padEnd(22)} ${e.value}`)
  }
  if (d.gaps.length > 0) {
    lines.push("")
    for (const gap of d.gaps) lines.push(`  gap: ${gap}`)
  }
  return lines.join("\n")
}
