/**
 * Environment for one scoped CLI journey.
 *
 * @since 1.0.0
 */

/**
 * Keep explicit overrides separate from the driver's managed directories.
 *
 * @category constructors
 * @since 1.0.0
 */
export const cliEnvironment = <
  State extends Readonly<Record<string, string>> & {
    readonly HOME: string
    readonly TMPDIR: string
    readonly XDG_CONFIG_HOME: string
    readonly XDG_DATA_HOME: string
  }
>(
  path: { readonly sep: string; readonly parse: (file: string) => { readonly root: string } },
  supplied: Readonly<Record<string, string>>,
  state: State
): State & Record<string, string> => {
  if (path.sep !== "\\") return { ...supplied, ...state }

  // libuv fills missing Windows profile and identity variables from the
  // parent even with extendEnv disabled. Supply them before spawning.
  const drive = path.parse(state.HOME).root.slice(0, -1)
  const managed = {
    ...state,
    HOMEDRIVE: drive,
    HOMEPATH: state.HOME.slice(drive.length),
    USERPROFILE: state.HOME,
    APPDATA: state.XDG_CONFIG_HOME,
    LOCALAPPDATA: state.XDG_DATA_HOME,
    TMP: state.TMPDIR,
    TEMP: state.TMPDIR,
    USERNAME: "smithers-test",
    USERDOMAIN: "",
    LOGONSERVER: ""
  }
  // Windows names are case-insensitive. Node may select the first spelling
  // after sorting, so a differently cased state override must not survive.
  const extra: Record<string, string> = { PATH: "" }
  for (const [key, value] of Object.entries(supplied)) {
    const name = key.toUpperCase()
    if (!Object.hasOwn(managed, name)) extra[name === "PATH" ? name : key] = value
  }
  return { ...extra, ...managed }
}
