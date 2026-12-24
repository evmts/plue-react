// Evaluation suites. Deterministic checks run here on real data. A missing
// measurement is unavailable: it is never zero and it never passes.
export const checkTypes = {
  judge: { label: "LLM rubric", param: "Rubric", value: "Require accurate claims backed by the supplied evidence." },
  test: { label: "Unit test results", param: "Minimum pass rate (%)", value: "100", number: [0, 100] },
  schema: { label: "Schema", param: "Fields, such as title:string, score:number", value: "summary:string" },
  exact: { label: "Exact match", param: "Expected value", value: "APPROVED" },
  custom: { label: "Custom scorer", param: "Scorer registered by your host", value: "scorer" },
  cost: { label: "Cost limit", param: "Maximum tokens", value: "8000", number: [1, 100000000] },
  latency: { label: "Latency limit", param: "Maximum seconds", value: "60", number: [1, 86400] },
  regression: { label: "Regression", param: "Baseline score", value: "80", number: [0, 100] }
}
export const MAX_CHECKS = 12
const fieldTypes = ["string", "number", "boolean", "array", "object"]

export const makeCheck = (kind, fields = {}) => ({
  kind, name: checkTypes[kind].label, value: checkTypes[kind].value, weight: "1", required: true,
  ...(kind === "regression" ? { drop: "3" } : {}), ...fields
})

const whole = (value, min, max) => typeof value === "string" && /^\d{1,9}$/.test(value) && Number(value) >= min && Number(value) <= max
const line = (value, max) => typeof value === "string" && value.length <= max && !/[\r\n]/.test(value)

// Structure only. An unfinished value remains editable, as in other blocks.
export function validChecks(checks) {
  return Array.isArray(checks) && checks.length <= MAX_CHECKS && checks.every(check =>
    check && typeof check === "object" && typeof check.kind === "string" && Object.hasOwn(checkTypes, check.kind) &&
    line(check.name, 80) && typeof check.value === "string" && check.value.length <= 2000 &&
    typeof check.weight === "string" && typeof check.required === "boolean" &&
    (check.kind === "regression" ? typeof check.drop === "string" : check.drop === undefined))
}

export function schemaFields(text) {
  const fields = text.split(",").map(item => item.trim()).filter(Boolean).map(item => {
    const [name, type = "string", ...rest] = item.split(":").map(part => part.trim())
    if (!name || rest.length || !fieldTypes.includes(type)) throw new Error("Use fields such as title:string, score:number.")
    return { name, type }
  })
  if (!fields.length) throw new Error("Add at least one schema field.")
  return fields
}

export function checkProblem(check) {
  const { number, param } = checkTypes[check.kind]
  if (!check.name.trim()) return "Give every check a name."
  if (!check.value.trim()) return `Fill in “${param}” for ${check.name}.`
  if (number && !whole(check.value, ...number)) return `${check.name} needs a whole number from ${number[0]} to ${number[1]}.`
  if (!whole(check.weight, 1, 100)) return `Set a weight from 1 to 100 for ${check.name}.`
  if (check.kind === "regression" && !whole(check.drop, 0, 100)) return "Set an allowed drop from 0 to 100."
  if (check.kind === "schema") {
    try { schemaFields(check.value) } catch (error) { return error.message }
  }
}

export function suiteProblem({ checks }) {
  if (!checks.length) return "Add a check to this suite."
  if (checks.every(check => check.kind === "regression")) return "Add a check for the regression to compare."
  for (const check of checks) {
    const issue = checkProblem(check)
    if (issue) return issue
  }
}

export function readScore(raw) {
  const match = /^(100|[1-9]?\d)\s*\n\s*([\s\S]+)$/.exec(raw.trim())
  if (!match) throw new Error("Eval needs a whole score from 0 to 100 on the first line and evidence below.")
  return { score: Number(match[1]), evidence: match[2] }
}

const settled = (ok, evidence, score = ok ? 100 : 0) => ({ status: ok ? "passed" : "failed", score, evidence })
export const unavailable = evidence => ({ status: "unavailable", evidence })

function testCounts(text) {
  try {
    const { passed, failed } = JSON.parse(text)
    if ([passed, failed].every(n => Number.isSafeInteger(n) && n >= 0)) return { passed, failed }
  } catch { /* Read a runner summary below. */ }
  const find = pattern => {
    const match = pattern.exec(text)
    return match ? Number(match[1]) : undefined
  }
  const passed = find(/^#\s*pass\s+(\d+)\s*$/m) ?? find(/\b(\d+)\s+pass(?:ed|ing)\b/i)
  const failed = find(/^#\s*fail\s+(\d+)\s*$/m) ?? find(/\b(\d+)\s+fail(?:ed|ing|ures?)\b/i)
  return passed === undefined && failed === undefined ? undefined : { passed: passed ?? 0, failed: failed ?? 0 }
}

const typeOf = value => Array.isArray(value) ? "array" : value === null ? "null" : typeof value

// Everything except a judge, a custom scorer and a regression, which need a
// model, a host or the other results.
export function measure(check, data, { tokens, seconds } = {}) {
  switch (check.kind) {
    case "exact": return data.trim() === check.value.trim()
      ? settled(true, "Matches the expected value") : settled(false, "Differs from the expected value")
    case "schema": {
      let value
      try { value = JSON.parse(data) } catch { return settled(false, "Result is not valid JSON") }
      if (typeOf(value) !== "object") return settled(false, "Result is not a JSON object")
      const wrong = schemaFields(check.value).filter(field =>
        !Object.hasOwn(value, field.name) || typeOf(value[field.name]) !== field.type)
      return wrong.length ? settled(false, "Missing or mistyped: " + wrong.map(field => field.name).join(", "))
        : settled(true, "All fields match")
    }
    case "test": {
      const counts = testCounts(data)
      const total = counts && counts.passed + counts.failed
      if (!total) return unavailable("No test results found")
      const rate = Math.floor(100 * counts.passed / total)
      return settled(rate >= Number(check.value), `${counts.passed} of ${total} tests passed`, rate)
    }
    case "cost": return tokens === undefined ? unavailable("Token use was not reported")
      : settled(tokens <= Number(check.value), `${tokens} of ${check.value} tokens`)
    case "latency": return seconds === undefined ? unavailable("Elapsed time was not measured")
      : settled(seconds <= Number(check.value), `${seconds.toFixed(1)} of ${check.value} seconds`)
  }
}

function mean(rows) {
  const measured = rows.filter(row => row.kind !== "regression" && row.score !== undefined)
  const weight = measured.reduce((sum, row) => sum + row.weight, 0)
  return weight ? Math.round(measured.reduce((sum, row) => sum + row.score * row.weight, 0) / weight) : undefined
}

export function verdict({ checks, threshold, scoring }, results) {
  const rows = checks.map((check, i) => ({ ...check, weight: Number(check.weight), ...(results[i] ?? unavailable("Did not run")) }))
  const score = mean(rows)
  if (score === undefined) throw new Error("No check produced a score. Provide its results or scorer.")
  for (const [i, row] of rows.entries()) {
    if (row.kind !== "regression") continue
    rows[i] = { ...row, ...settled(score >= Number(row.value) - Number(row.drop),
      `${score} against baseline ${row.value}, allowed drop ${row.drop}`) }
  }
  // Weighted scoring forgives a low score, never a missing required result.
  const passed = score >= Number(threshold) && rows.every(row => !row.required || row.status === "passed" ||
    (scoring === "weighted" && row.status === "failed"))
  return { passed, score, rows }
}

const marks = { passed: "✓", failed: "✗", unavailable: "–" }
export function verdictText({ passed, score, rows }) {
  return `${passed ? "PASS" : "FAIL"} · ${score}/100\n` + rows.map(row =>
    `${marks[row.status]} ${row.name} · ${row.status === "unavailable" ? "Unavailable" : row.score + "/100"} · ${row.evidence}`).join("\n")
}

// Eval and suite results share one prefix. Conditions and trends read it.
export function readVerdict(value) {
  const match = /^(PASS|FAIL) · (100|[1-9]?\d)\/100(?:\n|$)/.exec(value ?? "")
  return match ? { passed: match[1] === "PASS", score: Number(match[2]) } : undefined
}

export const checkLine = check => "- `" + check.kind + "` " + JSON.stringify(check.name) + " weight " + check.weight +
  (check.required ? ", required" : "") + (check.drop === undefined ? "" : ", drop " + check.drop) + ": " + JSON.stringify(check.value)

export function parseCheckLine(text) {
  const match = /^- `([a-z]+)` ("(?:[^"\\]|\\.)*") weight (\d+)(, required)?(?:, drop (\d+))?: ("(?:[^"\\]|\\.)*")$/.exec(text)
  if (!match || !Object.hasOwn(checkTypes, match[1])) return
  try {
    return makeCheck(match[1], { name: JSON.parse(match[2]), weight: match[3], required: !!match[4],
      ...(match[5] === undefined ? {} : { drop: match[5] }), value: JSON.parse(match[6]) })
  } catch { /* A hand-edited line stays ordinary Markdown. */ }
}
