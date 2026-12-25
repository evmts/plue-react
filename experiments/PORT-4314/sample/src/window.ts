/** Sample project for the demo: small, ordinary code with the shapes a review usually sees. */
export interface Row { id: number; name?: string | null; score: number }

export function visibleRange(count: number, top: number, height: number): { first: number; last: number } {
  if (count <= 0 || height <= 0) return { first: 0, last: -1 }
  const first = Math.min(Math.max(0, top), count - 1)
  return { first, last: Math.min(count - 1, first + height - 1) }
}

export function page(rows: Row[], index: number, size: number): Row[] {
  const start = Math.max(0, index) * Math.max(1, size)
  return rows.slice(start, start + Math.max(1, size))
}

export function labels(rows: Row[]): string[] {
  const out: string[] = []
  for (const row of rows) {
    const name = row.name ?? `row ${row.id}`
    out.push(name.trim())
  }
  return out
}

export function podium(rows: Row[], limit: number): number[] {
  const ids: number[] = []
  const sorted = [...rows].sort((a, b) => b.score - a.score)
  for (let i = 0; i < sorted.length && i < limit; i += 1) {
    ids.push(sorted[i].id)
  }
  return ids
}
