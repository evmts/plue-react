/**
 * Native-source bootstrap policy for CLI entrypoints.
 * @since 1.0.0
 */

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
