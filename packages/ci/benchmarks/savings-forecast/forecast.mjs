// Leave-one-out savings forecasts with jackknife+ ranges.
const mean = (values) => values.reduce((a, b) => a + b, 0) / values.length
const clip = (value) => Math.min(1, Math.max(0, value))

export const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b)
  const half = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2
}

const solve = (matrix, vector) => {
  const rows = matrix.map((row, i) => [...row, vector[i]])
  for (let i = 0; i < rows.length; i++) {
    const pivot = rows.slice(i).reduce((best, row, k) => Math.abs(row[i]) > Math.abs(rows[best][i]) ? i + k : best, i)
    ;[rows[i], rows[pivot]] = [rows[pivot], rows[i]]
    for (let j = 0; j < rows.length; j++) {
      if (j === i) continue
      const factor = rows[j][i] / rows[i][i]
      for (let k = i; k <= rows.length; k++) rows[j][k] -= factor * rows[i][k]
    }
  }
  return rows.map((row, i) => row[rows.length] / row[i])
}

/** Fits on rows of `{ x, y }`. A feature that is constant in training carries no weight. */
export const fitRidge = (rows, lambda) => {
  const width = rows[0].x.length
  const centers = Array.from({ length: width }, (_, j) => mean(rows.map((row) => row.x[j])))
  const scales = centers.map((c, j) => Math.sqrt(mean(rows.map((row) => (row.x[j] - c) ** 2))) || 1)
  const z = (x) => x.map((value, j) => (value - centers[j]) / scales[j])
  const center = mean(rows.map((row) => row.y))
  const design = rows.map((row) => z(row.x))
  const gram = centers.map((_, a) =>
    centers.map((_, b) => design.reduce((sum, d) => sum + d[a] * d[b], a === b ? lambda : 0))
  )
  const weights = solve(gram, centers.map((_, j) => design.reduce((sum, d, i) => sum + d[j] * (rows[i].y - center), 0)))
  return (x) => clip(center + z(x).reduce((sum, value, j) => sum + value * weights[j], 0))
}

export const fitMean = (rows) => {
  const value = mean(rows.map((row) => row.y))
  return () => value
}

/** Point forecast and jackknife+ range for one new repository. */
export const forecast = (rows, x, fit, level) => {
  const low = []
  const high = []
  for (let i = 0; i < rows.length; i++) {
    const model = fit(rows.filter((_, j) => j !== i))
    const miss = Math.abs(rows[i].y - model(rows[i].x))
    low.push(model(x) - miss)
    high.push(model(x) + miss)
  }
  low.sort((a, b) => a - b)
  high.sort((a, b) => a - b)
  const tail = 1 - level
  // The epsilon keeps 0.2 * 10 from rounding up a rank.
  const lowRank = Math.floor(tail * (rows.length + 1) + 1e-9)
  const highRank = Math.ceil(level * (rows.length + 1) - 1e-9)
  return {
    point: fit(rows)(x),
    lower: lowRank < 1 ? 0 : clip(low[lowRank - 1]),
    upper: highRank > rows.length ? 1 : clip(high[highRank - 1])
  }
}

export const leaveOneOut = (rows, fit, level) =>
  rows.map((row, i) => {
    const range = forecast(rows.filter((_, j) => j !== i), row.x, fit, level)
    return score(row.repo, range, row.y)
  })

export const score = (repo, range, actual) => ({
  repo,
  ...range,
  actual,
  error: Math.abs(range.point - actual),
  covered: actual >= range.lower && actual <= range.upper
})

export const summarize = (scores) => ({
  covered: scores.filter((s) => s.covered).length,
  total: scores.length,
  medianError: median(scores.map((s) => s.error)),
  medianWidth: median(scores.map((s) => s.upper - s.lower))
})

/** Applies the thresholds fixed in protocol.json. Any kill condition wins. */
export const decide = ({ go, kill, otherwise }, { baseline, model, sealedCovered }) => {
  const reduction = baseline.medianError === 0 ? 0 : 1 - model.medianError / baseline.medianError
  const verdict = model.covered <= kill.maxCovered || reduction <= kill.maxMedianErrorReduction
    ? "kill"
    : model.covered >= go.minCovered && reduction >= go.minMedianErrorReduction && sealedCovered >= go.minSealedCovered
    ? "go"
    : otherwise
  return { medianErrorReduction: reduction, verdict }
}
