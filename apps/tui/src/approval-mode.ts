/** `ask` waits for y/n, `all` asks nothing, `deny` refuses every consequential call. */
export type Mode = "ask" | "all" | "deny"

export const environmentKey = "SMITHERS_TUI_APPROVE"

/**
 * Every call runs unasked by default. `--approve` (winning) or
 * `SMITHERS_TUI_APPROVE` set to `ask` or `deny` turns the gate on.
 */
export const mode = (
  env: Readonly<Record<string, string | undefined>>,
  options: { readonly print: boolean; readonly flag?: string | undefined }
): Mode | { readonly error: string } => {
  const [value, name, joiner] = options.flag !== undefined
    ? [options.flag, "--approve", " "]
    : [env[environmentKey], environmentKey, "="]
  if (value === undefined || value === "") return "all"
  if (value !== "ask" && value !== "all" && value !== "deny") {
    return { error: `${name} must be ask, all or deny` }
  }
  if (value === "ask" && options.print) return { error: `${name}${joiner}ask needs the interactive TUI` }
  return value
}

/**
 * Whether `all` was asked for by name, with `--approve all` or
 * `SMITHERS_TUI_APPROVE=all`, rather than reached by default. Only a named
 * `all` lets a wrapped vendor worker bypass its own permissions and sandbox.
 */
export const explicitAll = (
  env: Readonly<Record<string, string | undefined>>,
  flag?: string | undefined
): boolean => (flag !== undefined ? flag : env[environmentKey]) === "all"
