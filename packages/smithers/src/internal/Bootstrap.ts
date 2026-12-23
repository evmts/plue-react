/**
 * Native-source bootstrap policy for CLI entrypoints.
 * @since 1.0.0
 */

import { fileURLToPath } from "node:url"

/**
 * Keep persisted callback fingerprints on the established declaration compiler.
 * @category predicates
 * @since 1.0.0
 */
export const deferTypeScript = (args: ReadonlyArray<string>): boolean =>
  args[0] === "environment" &&
  ["add", "list", "view", "remove"].includes(args[1] ?? "") &&
  !args.some((arg) => /^--(?:mcp|http)(?:=|$)/.test(arg))

/**
 * Only profile operations can omit the rest of the tree. Discovery,
 * protocols, forwarding, and unfamiliar switches need the full registry.
 * @category predicates
 * @since 1.0.0
 */
export const profileInvocation = (args: ReadonlyArray<string>) =>
  deferTypeScript(args) && args.slice(2).every((word) =>
    !word.startsWith("-") ||
    /^(?:--(?:json|local|silent)|--(?:format|audience|ui|directory|home|ssh|workspace)(?:=.*)?)$/.test(word)
  )

/**
 * A second cold VibeLang import otherwise prefills the entire workspace.
 * Name the CLI project only while the source executable loads its registry.
 * Nested packages keep their own projects. Restore discovery before a
 * command can load project declarations or start another process.
 * @category execution
 * @since 1.0.0
 */
export const withRegistryProject = async <A>(
  load: () => Promise<A>,
  env: Record<string, string | undefined>,
  executable: string | undefined,
  source: string = import.meta.url
): Promise<A> => {
  if (
    env["VIBELANG_PROJECT"] !== undefined || !source.endsWith("/src/internal/Bootstrap.ts") ||
    (executable !== fileURLToPath(new URL("../../bin/smithers.mjs", source)) &&
      executable !== fileURLToPath(new URL("../bin.ts", source)))
  ) return load()
  env["VIBELANG_PROJECT"] = fileURLToPath(new URL("../../tsconfig.json", source))
  try {
    return await load()
  } finally {
    delete env["VIBELANG_PROJECT"]
  }
}
