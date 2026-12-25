// Files bug reports from an inbox folder as tracker issues and sorts the report files.
const parse = (text) => {
  try {
    const report = JSON.parse(text)
    return report.id && report.title ? report : undefined
  } catch {
    return undefined
  }
}
const moved = (path, folder) => path.replace("/inbox/", `/${folder}/`)

export default {
  name: "triage-inbox",
  writes: { local: ["workspace/.triage/**"], tracker: ["issues/**"] },
  onFailure: "Reports are handled in name order. If the tracker refuses one, the flow stops there: earlier reports stay handled, that report stays in the inbox and the log is not written.",

  plan(view) {
    const effects = []
    const lines = []
    for (const path of view.list("workspace/.triage/inbox")) {
      const text = view.read(path)
      const report = parse(text)
      if (report?.severity === "low") continue
      if (!report) {
        lines.push(`rejected ${path}`)
      } else if (view.remoteGet("tracker", `issues/${report.id}`) === undefined) {
        effects.push({ where: "tracker", path: `issues/${report.id}`, op: "create", content: report.title })
        lines.push(`filed ${report.id}`)
      }
      effects.push({ where: "local", path: moved(path, report ? "done" : "rejected"), op: "create", content: text })
      effects.push({ where: "local", path, op: "delete" })
    }
    if (lines.length > 0) {
      const log = "workspace/.triage/log.txt"
      effects.push({ where: "local", path: log, op: "change", content: view.read(log) + lines.join("\n") + "\n" })
    }
    return effects
  },

  async run(io) {
    const lines = []
    for (const path of await io.list("workspace/.triage/inbox")) {
      const text = await io.read(path)
      const report = parse(text)
      if (report?.severity === "low") continue
      if (!report) {
        lines.push(`rejected ${path}`)
      } else if ((await io.remoteGet("tracker", `issues/${report.id}`)) === undefined) {
        await io.remotePut("tracker", `issues/${report.id}`, report.title)
        lines.push(`filed ${report.id}`)
      }
      await io.write(moved(path, report ? "done" : "rejected"), text)
      await io.remove(path)
    }
    const log = "workspace/.triage/log.txt"
    if (lines.length > 0) await io.write(log, (await io.read(log)) + lines.join("\n") + "\n")
  }
}
