import { join } from "node:path";
import { parseArgs } from "node:util";
import { readConfig, readJson } from "./config.mjs";
import { profilePath, recommendation, writeProfile } from "./profile.mjs";
import { measureEdits } from "./probes.mjs";
import { run } from "./adapters.mjs";

export function compareRuns(baseline, trial) {
  const results = profile => profile.rows.map(row => [row.label, row.tests?.outcomes ?? null])
    .sort(([a], [b]) => a.localeCompare(b));
  if (JSON.stringify(results(baseline)) !== JSON.stringify(results(trial)))
    throw Error("Target or test outcomes differ from the fresh run. Do not enable reuse.");
}

// Only execute the project's declared graph. A timing observation can never
// prove a command is offline. Only reviewed input contracts opt into reuse.
export async function optimize(args) {
  const { values } = parseArgs({ args, options: {
    jobs: { type: "string", default: "4" }, "test-edit": { type: "string" },
    "source-edit": { type: "string" }, "shared-edit": { type: "string" },
  } });
  const config = readConfig();
  const ci = !!config.tests || Object.keys(config.checks ?? {}).length > 0;
  const phases = ci ? {
    fresh: ["--force"],
    prime: ["--incremental", "--refresh-checks"],
    control: ["--incremental", "--refresh-checks"],
    warm: ["--incremental"],
  } : { fresh: ["--force"], warm: [] };
  const report = { scope: ci ? "configured CI" : "build and lint only", phases: {}, complete: false };
  const save = () => writeProfile("optimization", report);
  save();
  for (const [phase, flags] of Object.entries(phases)) {
    console.log("[optimize] " + phase + " · " + report.scope);
    const id = "trial-" + crypto.randomUUID();
    const start = performance.now();
    await run([process.execPath, join(import.meta.dir, "cli.mjs"), ci ? "ci" : "check",
      "--profile=" + id, "--jobs=" + values.jobs, ...flags]);
    const trial = readJson(profilePath(id));
    trial.wallMs = Math.round(performance.now() - start);
    report.phases[phase] = trial;
    save();
    compareRuns(report.phases.fresh, trial);
    console.log("[optimize] " + phase + " " + trial.wallMs + "ms");
  }
  const { control, warm } = report.phases;
  for (const [name, profile] of Object.entries({ control, warm })) {
    if (!profile) continue;
    console.log("[optimize] " + name + " dependency path " + profile.critical.path.join(" → "));
    for (const label of profile.ranking) {
      const row = profile.rows.find(item => item.label === label);
      row.recommendation = recommendation(row);
      console.log("[optimize] " + label + " " + row.ms + "ms " + row.status + " (" + row.reason + ") " + row.recommendation);
    }
  }
  if (control) {
    report.checks = control.rows.filter(row => row.label.startsWith("ci#") && !row.tests).map(row => {
      const next = warm.rows.find(other => other.label === row.label);
      return { label: row.label, controlMs: row.ms, warmMs: next.ms, reused: next.status === "hit",
        critical: !row.slackMs, deltaMs: row.ms - next.ms };
    }).sort((a, b) => Number(b.critical) - Number(a.critical) || b.deltaMs - a.deltaMs);
    for (const check of report.checks)
      console.log("[optimize] " + check.label + " " + check.controlMs + "ms → " + check.warmMs + "ms " +
        (check.reused ? "verified" : "executed") + (check.critical ? " · control critical path" : ""));
  }
  save();
  await measureEdits(values, report);
  report.complete = true;
  save();
  console.log("Compared target labels and per-file counts. Review " + profilePath("optimization"));
  return report;
}
