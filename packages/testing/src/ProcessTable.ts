/**
 * Bounded, explicit-column process probes for real-process tests.
 *
 * Kept on its own subpath because browser test hosts cannot load child_process.
 * @since 1.0.0
 */

import { spawnSync, type SpawnSyncOptionsWithStringEncoding, type SpawnSyncReturns } from "node:child_process"
import { win32 } from "node:path"

/**
 * Supported POSIX process-table columns.
 * @category models
 * @since 1.0.0
 */
export type Column = "pid" | "ppid" | "pgid" | "stat" | "comm" | "args" | "rss" | "lstart"

/**
 * Explicit columns and an optional single-process selection.
 * @category models
 * @since 1.0.0
 */
export interface Query {
  readonly columns: readonly [Column, ...Array<Column>]
  readonly pid?: number
  readonly timeoutMs?: number
  /** Select a host in transport tests; ordinary callers use the current OS. */
  readonly platform?: NodeJS.Platform
}

/**
 * The process boundary, injectable for buffer and failure regressions.
 * @category models
 * @since 1.0.0
 */
export type Spawn = (
  command: string,
  args: ReadonlyArray<string>,
  options: SpawnSyncOptionsWithStringEncoding
) => SpawnSyncReturns<string>

// `pid` reaches the Windows probe inside a PowerShell script, so a value an
// untyped caller passed as a string would be code there. Refuse anything but a
// positive integer before either transport sees it.
const validPid = (pid: unknown): void => {
  if (pid !== undefined && (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0)) {
    throw new Error(`Process probe needs a positive integer pid, got ${typeof pid}`)
  }
}

/**
 * Queries only the requested columns, with a 64 MiB ceiling for busy hosts.
 * Prefer `comm` for executable names; script-marker containment probes need
 * `args` because an interpreted script's executable name is its interpreter.
 * A selected pid must be a positive integer. A missing selected pid returns empty text. Probe failures always throw, so
 * an overflow or permission failure cannot masquerade as successful cleanup.
 * @category getters
 * @since 1.0.0
 */
export const query = (input: Query, spawn: Spawn = spawnSync): string => {
  const { columns, pid, timeoutMs, platform = process.platform } = input
  validPid(pid)
  if (platform === "win32") {
    return queryWindows(input, spawn)
  }
  const result = spawn("ps", [
    ...(pid === undefined ? ["-A"] : ["-p", String(pid)]),
    "-ww",
    "-o",
    columns.map((column) => `${column}=`).join(",")
  ], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    env: { LC_ALL: "C", PATH: "/usr/bin:/bin" }
  })
  if (result.error !== undefined) throw result.error
  if (result.status === 0 && result.stdout.trim() !== "") return result.stdout
  if (pid !== undefined && result.status === 1 && result.stdout.trim() === "" && result.stderr === "") {
    return result.stdout
  }
  throw new Error(`ps failed (${result.status}): ${result.stderr}`)
}

// A fresh shell spends part of the caller's deadline finding and loading
// Get-CimInstance. Use the .NET snapshot or a projected WMI query directly.
type WindowsColumn = Exclude<Column, "pgid">

const windowsRow = (fields: ReadonlyArray<string>): string =>
  `[Console]::Out.WriteLine((@(${fields.join(", ")}) -join ' '))`

// Columns the kernel's process snapshot answers without a WMI round trip.
// `comm` is absent because .NET strips the `.exe` that WMI reports.
const snapshotExpressions: Partial<Record<WindowsColumn, string>> = {
  pid: "[string]$p.Id",
  stat: "'S'",
  rss: "[string][math]::Ceiling([double]$p.WorkingSet64 / 1024)"
}

// The snapshot must contain the probe itself (`$PID`), so an incomplete
// enumeration fails instead of reading as "the selected process is gone".
const snapshotScript = (fields: ReadonlyArray<string>, pid: number | undefined): string => {
  const row = pid === undefined ? windowsRow(fields) : `if ($p.Id -eq ${pid}) { ${windowsRow(fields)} }`
  return [
    "$seen = $false",
    "foreach ($p in [System.Diagnostics.Process]::GetProcesses()) {",
    "  if ($p.Id -eq $PID) { $seen = $true }",
    `  ${row}`,
    "}",
    "if (-not $seen) { throw 'Incomplete process snapshot' }"
  ].join("\n")
}

const wmiColumns: Record<WindowsColumn, { readonly property: string; readonly expression: string }> = {
  pid: { property: "ProcessId", expression: "[string]$p.ProcessId" },
  ppid: { property: "ParentProcessId", expression: "[string]$p.ParentProcessId" },
  stat: { property: "ProcessId", expression: "'S'" },
  comm: { property: "Name", expression: "[string]$p.Name" },
  args: { property: "CommandLine", expression: "([string]$p.CommandLine -replace '[\\r\\n]+', ' ')" },
  rss: {
    property: "WorkingSetSize",
    expression: "[string][math]::Ceiling([double]$p.WorkingSetSize / 1024)"
  },
  lstart: {
    property: "CreationDate",
    expression:
      "[System.Management.ManagementDateTimeConverter]::ToDateTime($p.CreationDate).ToString('ddd MMM dd HH:mm:ss yyyy', [Globalization.CultureInfo]::InvariantCulture)"
  }
}

const wmiScript = (columns: ReadonlyArray<WindowsColumn>, pid: number | undefined): string => {
  const properties = [...new Set(["ProcessId", ...columns.map((column) => wmiColumns[column].property)])].join(", ")
  const where = pid === undefined ? "" : ` WHERE ProcessId = ${pid}`
  const row = windowsRow(columns.map((column) => wmiColumns[column].expression))
  return `foreach ($p in ([wmisearcher]'SELECT ${properties} FROM Win32_Process${where}').Get()) { ${row} }`
}

/**
 * Windows has no `ps`; query the operating system's process records directly.
 *
 * @category getters
 * @since 1.0.0
 */
export const queryWindows = ({ columns, pid, timeoutMs }: Query, spawn: Spawn = spawnSync): string => {
  validPid(pid)
  if (columns.includes("pgid")) throw new Error("Windows has no POSIX process groups")
  const requested = columns as ReadonlyArray<WindowsColumn>
  const snapshotFields = requested.flatMap((column) => snapshotExpressions[column] ?? [])
  const body = snapshotFields.length === requested.length
    ? snapshotScript(snapshotFields, pid)
    : wmiScript(requested, pid)
  const script = `$ErrorActionPreference = 'Stop'; ${body}`
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows"
  if (!win32.isAbsolute(systemRoot) || win32.parse(systemRoot).root.length <= 1) {
    throw new Error("Windows process probe needs a fully qualified SystemRoot")
  }
  const system32 = win32.join(systemRoot, "System32")
  const powershell = win32.join(system32, "WindowsPowerShell", "v1.0", "powershell.exe")
  const result = spawn(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
    env: { SystemRoot: systemRoot, PATH: system32 }
  })
  if (result.error !== undefined) throw result.error
  if (result.status === 0 && (result.stdout.trim() !== "" || pid !== undefined)) return result.stdout
  throw new Error(`Windows process query failed (${result.status}): ${result.stderr}`)
}
