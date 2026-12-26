export function overlap(fromA: number, toA: number, fromB: number, toB: number): number {
  const start = Math.max(fromA, fromB)
  const end = Math.min(toA, toB)
  if (end < start) {
    return 0
  } else {
    return end - start
  }
}

export function earlier(value: number, by: number): number {
  return Math.max(0, value - by)
}
