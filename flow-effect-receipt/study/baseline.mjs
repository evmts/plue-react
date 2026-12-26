// What a comparison would see if it used the measurement Smithers takes today: size and modification
// time of workspace files, with derived folders, links and compiled files skipped, and no remotes.
// Reimplemented from TreeFingerprint.ts and WorkspaceObservation.ts at commit a844084c. Smithers folds
// this into one changed-or-not digest. Here it is kept per path, which is the more generous reading.
import { lstatSync, readdirSync } from "node:fs"
import { join } from "node:path"

const skipped = new Set([
  ".git", ".hg", ".jj", ".svn", ".flows", ".artifacts", ".backend-go-modcache", ".pnpm-store", ".worktrees",
  "worktrees", "node_modules", "__pycache__", ".venv", ".tox", ".nox", ".eggs", ".mypy_cache", ".pytest_cache",
  ".ruff_cache", ".gradle", ".turbo", ".next", "venv", "target"
])
const compiled = /\.(pyc|pyo|pyd|so|o|a|dylib|class|egg-info)$/

export const measure = (root) => {
  const files = new Map()
  const visit = (path) => {
    for (const name of readdirSync(join(root, path))) {
      if (skipped.has(name) || compiled.test(name)) continue
      const stat = lstatSync(join(root, path, name))
      if (stat.isDirectory()) visit(`${path}/${name}`)
      else if (stat.isFile()) files.set(`${path}/${name}`, `${stat.size} ${stat.mtime.getTime()}`)
    }
  }
  visit("workspace")
  return files
}

// The paths that moved although the receipt did not predict it.
export const unpredicted = (receipt, before, after) => {
  const planned = new Set(receipt.effects.map((effect) => effect.path))
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path) !== after.get(path) && !planned.has(path))
}
