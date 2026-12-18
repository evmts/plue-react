/** Read the private "heartbeat" KV value on stdin. No account or API key in this reader. */
import { readFileSync } from "node:fs"
import { pathToFileURL } from "node:url"

export function render(data, now = Date.now()) {
  if (!Number.isFinite(data.at) || (!data.current && !Array.isArray(data.checks))) throw Error("No valid observation")
  const stale = data.at > now || now - data.at >= 300000
  const lines = [
    "Smithers CI  |  " + new Date(data.at).toISOString() + (stale ? "  STALE — check the scheduled Worker" : ""),
    "Sender gate  " + (data.mailMode ?? "unknown") + (data.sender?.verified ? " · verified" : " · unverified"),
    "Last provider acceptance  " + (data.sender?.lastAcceptedAt ? new Date(data.sender.lastAcceptedAt).toISOString() : "unknown"),
    "Alert delivery  " + (data.alertReceipts
      ? data.alertReceipts.delivered + " delivered, " + data.alertReceipts.failed + " failed, " +
        data.alertReceipts.unconfirmed + " unconfirmed" + (data.alertReceipts.readDenied ? " · API read access denied" : "")
      : "unknown") + " · verify human receipt separately",
    "Receipt source  " + (data.alertReceipts?.source ?? "unknown"),
    "Waitlist notices  " + (data.waitlist
      ? data.waitlist.observed + " retained tagged requests" +
        (data.waitlist.firstObservedAt ? " since " + new Date(data.waitlist.firstObservedAt).toISOString() : "") +
        " in " + data.waitlist.batches + " batches, " + data.waitlist.accepted +
        " accepted, " + data.waitlist.delivered + " delivered, " + data.waitlist.failed + " failed, " +
        (data.waitlist.observed - data.waitlist.delivered - data.waitlist.failed) + " unresolved, " +
        (data.waitlist.unverifiable ?? "unknown") + " unverifiable · untagged history excluded"
      : "unknown"),
    "Write failures in overlapping 15-minute buckets  " + (data.writeErrors?.at === data.at
      ? data.writeErrors.routes.map((r) => r.route + " " + r.count).join(", ") : "unavailable"),
    "Mail batches pending " + data.queued + ", including " + data.review + " needing manual reconciliation",
    "Mail states  " + (data.statuses.map((s) => s.status + " " + s.n).join(", ") || "No deliveries yet"),
    "Registry  " + data.packages + " packages, " + data.scan.unavailable + " unavailable in last slice",
    "Missing mirror entries  " + data.unmirrored,
    "",
    "Most recent probes",
    ...data.checks.map((c) => (c.ok ? "  OK    " : "  CHECK ") + (c.name === "measurement" ? "summary storage readable" : c.name).padEnd(28) + c.ms + " ms")
  ]
  const active = data.current
  if (data.browserMeasurement === "disabled") lines.push("Browser measurement disabled. Visitor counts unknown.")
  else if (active) {
    lines.push(
      "",
      active.day + " UTC so far  |  " + active.visitors + " observed browsers",
      "Stage                         Browsers   Events"
    )
    for (const [k, v] of Object.entries(active.stages))
      lines.push(k.padEnd(30) + String(v.visitors).padStart(8) + String(v.events).padStart(9))
    lines.push("Stages overlap. Browser returns are opt-in. Replay answers are voluntary.")
  } else lines.push("Site measurement unavailable")
  lines.push("", "Recent events")
  for (const event of data.recent) {
    lines.push(new Date(event.at).toISOString() + "  " + (event.kind === "daily" ? event.id : event.detail))
  }
  lines.push("", data.lastReport?.detail ?? "First daily digest is scheduled for 16:00 UTC after the first observed day.")
  return { stale, text: lines.join("\n") }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = render(JSON.parse(readFileSync(0, "utf8")))
  console.log(result.text)
  if (result.stale) process.exitCode = 2
}
