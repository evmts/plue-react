import { mkdirSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Run generated examples outside the checkout. A planner can be reading the
 * package tree while a test removes its scratch project. Preserve normal
 * package imports and the agent's self-reference without copying dependencies.
 */
export const exampleProject = (temporary: string): string => {
  const root = join(temporary, "project")
  const scope = join(root, "node_modules", "@smthrs")
  mkdirSync(scope, { recursive: true })
  symlinkSync(fileURLToPath(new URL("../node_modules", import.meta.url)), join(temporary, "node_modules"), "junction")
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), join(scope, "agent"), "junction")
  return root
}
