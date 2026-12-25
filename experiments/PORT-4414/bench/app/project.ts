/**
 * The task every arm runs: a coding agent edits a small project, one edit per
 * durable step. Pure data, shared by the browser arms and the Node oracle; the
 * oracle in `../lib/oracle.mjs` computes the expected result on its own.
 */

/** A deterministic stream of 32-bit integers. */
export const prng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return (t ^ (t >>> 14)) >>> 0
}

/** `bytes` of source-like text. */
export const text = (next: () => number, bytes: number): string => {
  let out = ""
  while (out.length < bytes) {
    out += `export const v${(next() % 100000).toString(36)} = ${next() % 1000} // ${next().toString(16)}\n`
  }
  return out
}

/** The project before the first edit: path to text. `steps` edits need their own source files. */
export const project = (steps: number, seed = 1): Map<string, string> => {
  const next = prng(seed)
  const files = new Map<string, string>()
  files.set("/repo/CHANGELOG.md", "# Changes\n")
  files.set("/repo/LICENSE_HEADER", "// Licensed to the example project\n")
  for (let p = 0; p < 4; p++) {
    files.set(`/repo/packages/p${p}/package.json`, `${JSON.stringify({ name: `p${p}`, version: 1 })}\n`)
  }
  let index = ""
  let todo = ""
  for (let i = 0; i < steps; i++) {
    index += `import "./mod${i}.ts"\n`
    todo += `// TODO(${i}) ${next().toString(16)}\n`
    files.set(`/repo/src/mod${i}.ts`, text(next, 1000 + next() % 3000))
    files.set(`/repo/src/a${i}.ts`, text(next, 1000 + next() % 3000))
  }
  files.set("/repo/src/index.ts", index)
  files.set("/repo/src/todo.ts", todo)
  return files
}
