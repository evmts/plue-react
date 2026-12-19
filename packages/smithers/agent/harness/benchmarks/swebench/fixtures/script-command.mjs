import { spawnSync } from "node:child_process"

// Windows cannot start a .sh file as a native executable. Pass the path
// and each argument separately to Git Bash. On POSIX, exercise the script's
// real shebang and executable bit, just as the benchmark drivers do.
export const scriptCommand = (file, args, platform = process.platform) =>
  platform === "win32" ? ["bash", [file.replaceAll("\\", "/"), ...args]] : [file, args]

export const spawnScriptSync = (file, args, options) => spawnSync(...scriptCommand(file, args), options)
