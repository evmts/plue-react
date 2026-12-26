// Places steps in rows, each below everything it waits for. A row too wide to
// read wraps. Linear in steps and links, so opening a large run stays quick.
export const card = { width: 208, height: 56, across: 28, down: 72 }

export function layout(graph) {
  const { count, order, waits, next } = graph
  const depth = new Int32Array(count), x = new Float64Array(count), y = new Float64Array(count)
  let deepest = 0
  for (const i of order) {
    for (let e = waits.start[i]; e < waits.start[i + 1]; e++) depth[i] = Math.max(depth[i], depth[waits.list[e]] + 1)
    deepest = Math.max(deepest, depth[i])
  }
  // A step with nothing to wait for sits just above the first step that needs it.
  for (let k = count - 1; k >= 0; k--) {
    const i = order[k]
    if (waits.start[i] < waits.start[i + 1] || next.start[i] === next.start[i + 1]) continue
    let first = Infinity
    for (let e = next.start[i]; e < next.start[i + 1]; e++) first = Math.min(first, depth[next.list[e]])
    depth[i] = first - 1
  }
  const rows = Array.from({ length: deepest + 1 }, () => [])
  for (const i of order) rows[depth[i]].push(i)
  const place = new Float64Array(count)
  const sort = (row, links) => {
    const pull = new Map(row.map((i, at) => {
      let sum = 0
      const size = links.start[i + 1] - links.start[i]
      for (let e = links.start[i]; e < links.start[i + 1]; e++) sum += place[links.list[e]]
      return [i, size ? sum / size : (at + .5) / row.length]
    }))
    row.sort((a, b) => pull.get(a) - pull.get(b) || a - b)
    for (const [at, i] of row.entries()) place[i] = (at + .5) / row.length
  }
  for (const row of rows) for (const [at, i] of row.entries()) place[i] = (at + .5) / row.length
  for (let sweep = 0; sweep < 4; sweep++) {
    if (sweep % 2) for (let r = rows.length - 2; r >= 0; r--) sort(rows[r], next)
    else for (let r = 1; r < rows.length; r++) sort(rows[r], waits)
  }
  const most = Math.max(5, Math.ceil(Math.sqrt(count) * .9))
  let top = 0, width = 0
  for (const row of rows) {
    for (let from = 0; from < row.length; from += most) {
      const line = row.slice(from, from + most), wide = line.length * (card.width + card.across) - card.across
      for (const [at, i] of line.entries()) { x[i] = at * (card.width + card.across) - wide / 2; y[i] = top }
      width = Math.max(width, wide)
      top += card.height + (from + most < row.length ? 20 : card.down)
    }
  }
  for (let i = 0; i < count; i++) x[i] += width / 2
  return { x, y, width, height: top - card.down }
}
