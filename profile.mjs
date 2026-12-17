import { lstatSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { cacheDir } from "./config.mjs";

export function profilePath(name) {
  if (!/^[a-z0-9-]{1,90}$/i.test(name)) throw Error("Use a simple profile name");
  return cacheDir + "/profile-" + name + ".json";
}

export function writeProfile(name, value) {
  const path = profilePath(name);
  mkdirSync(cacheDir, { recursive: true });
  if (lstatSync(cacheDir).isSymbolicLink()) throw Error("Unsafe cache directory");
  const tmp = path + "." + crypto.randomUUID();
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
}

// Compare dependency paths, not summed worker time. This is a scheduling
// estimate with unlimited workers. Wall time includes startup and queueing.
export function analyze(rows, elapsedMs) {
  const paths = new Map();
  for (const row of rows) {
    let longest = { ms: 0, path: [] };
    for (const dep of row.dependencies) {
      const parent = paths.get(dep);
      if (parent.ms > longest.ms) longest = parent;
    }
    paths.set(row.label, { ms: longest.ms + row.ms, path: [...longest.path, row.label] });
  }
  let critical = { ms: 0, path: [] };
  for (const chain of paths.values()) if (chain.ms > critical.ms) critical = chain;
  const tail = new Map();
  for (const row of [...rows].reverse()) {
    const rest = tail.get(row.label) ?? 0;
    row.slackMs = critical.ms - paths.get(row.label).ms - rest;
    for (const dep of row.dependencies) tail.set(dep, Math.max(tail.get(dep) ?? 0, row.ms + rest));
  }
  const ranking = rows.filter(row => row.status !== "empty")
    .sort((a, b) => a.slackMs - b.slackMs || b.ms - a.ms)
    .map(row => row.label);
  return { elapsedMs, critical, ranking, rows };
}

export function recommendation(row) {
  if (row.status === "restored") return "Find what rewrites or removes this output.";
  if (row.status === "hit") return "Profile input hashing and output verification.";
  if (row.reason === "reuse not declared") return "Audit file, tool and environment inputs. Keep external checks live.";
  if (row.tests) return "Inspect rerun files. Integration and skipped tests must stay live.";
  if (row.reason === "forced") return "Compare the warm run.";
  if (row.reason === "reuse disabled") return "Check build flags and incremental mode.";
  return "Inspect changing inputs, dependencies, tools, environment and outputs.";
}
