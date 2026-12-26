/** A unified diff of one file, enough for a reviewer prompt. Common ends are trimmed, then the middle is aligned by LCS. */
export const unifiedDiff = (path: string, before: string, after: string, context = 3): string => {
  if (before === after) return ""
  const a = before.split("\n")
  const b = after.split("\n")
  if (a.at(-1) === "") a.pop()
  if (b.at(-1) === "") b.pop()
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head += 1
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1
  const x = a.slice(head, a.length - tail)
  const y = b.slice(head, b.length - tail)
  const table = Array.from({ length: x.length + 1 }, () => new Int32Array(y.length + 1))
  for (let i = x.length - 1; i >= 0; i -= 1) {
    for (let j = y.length - 1; j >= 0; j -= 1) {
      table[i][j] = x[i] === y[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }
  const rows: Array<{ mark: " " | "-" | "+"; text: string; old: number; now: number }> = []
  const push = (mark: " " | "-" | "+", text: string) => {
    rows.push({ mark, text, old, now })
    if (mark !== "+") old += 1
    if (mark !== "-") now += 1
  }
  let old = 1
  let now = 1
  for (let i = 0; i < head; i += 1) push(" ", a[i])
  let i = 0
  let j = 0
  while (i < x.length || j < y.length) {
    if (i < x.length && j < y.length && x[i] === y[j]) {
      push(" ", x[i])
      i += 1
      j += 1
    } else if (i < x.length && (j >= y.length || table[i + 1][j] >= table[i][j + 1])) push("-", x[i++])
    else push("+", y[j++])
  }
  for (let k = a.length - tail; k < a.length; k += 1) push(" ", a[k])

  const out = [`--- a/${path}`, `+++ b/${path}`]
  let at = 0
  while (at < rows.length) {
    if (rows[at].mark === " ") {
      at += 1
      continue
    }
    const from = Math.max(0, at - context)
    let last = at
    for (let k = at; k < rows.length && k <= last + 2 * context; k += 1) if (rows[k].mark !== " ") last = k
    const hunk = rows.slice(from, Math.min(rows.length, last + context + 1))
    const count = (skip: string) => hunk.filter((row) => row.mark !== skip).length
    out.push(`@@ -${hunk[0].old},${count("+")} +${hunk[0].now},${count("-")} @@`)
    for (const row of hunk) out.push(row.mark + row.text)
    at = last + context + 1
  }
  return `${out.join("\n")}\n`
}
