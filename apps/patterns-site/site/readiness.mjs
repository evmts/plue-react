// Preflight and execution must agree on the exact role and run mode.
// No draft, sample, model response or skill capability can grant a binding.
export const bindingsFor = (mode, host) => ["api", "local", "mcp"].includes(mode) ? host : undefined

export function toolStatus(step, installed, bindings) {
  const name = step.role?.trim()
  if (installed) return "Included in the installed program"
  if (!name) return "Enter a tool name"
  return bindings?.tools.get(name) ? "Provided by host" : "Unbound · supply a result in Play"
}

export function nextRuns({ time, days }, now = new Date()) {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time) || !/^(\*|1-5|[0-6])$/.test(days)) return []
  const cursor = new Date(now)
  const [hour, minute] = time.split(":").map(Number)
  cursor.setUTCHours(hour, minute, 0, 0)
  const runs = []
  for (let i = 0; i <= 21 && runs.length < 3; i++) {
    const day = cursor.getUTCDay()
    if (cursor > now && (days === "*" || (days === "1-5" ? day > 0 && day < 6 : Number(days) === day))) {
      runs.push(cursor.toISOString())
    }
    cursor.setUTCDate(cursor.getUTCDate() + 1)
  }
  return runs
}

export function scheduleText(trigger) {
  const dates = nextRuns(trigger)
  if (!dates.length) return "Choose a valid UTC time. Schedule inactive."
  const format = new Intl.DateTimeFormat("en", { timeZone: "UTC", month: "short", day: "numeric" })
  return "Next three if activated · " + trigger.time + " UTC\n" + dates.map(date => format.format(new Date(date))).join("  ·  ")
}
