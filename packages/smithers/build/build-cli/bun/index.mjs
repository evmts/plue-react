// A plan is also useful to clients which only want to display work.
import { readConfig } from "./config.mjs";
import { plan, workspaces } from "./graph.mjs";
export { readConfig, workspaces, plan };
export { explain, impacted, shard } from "./impact.mjs";

export function workspacePlan(command, filters = [], config = readConfig()) {
  if (command === "ci" && filters.length) throw Error("ci requires the complete workspace");
  const packages = workspaces(config);
  const targets = plan(packages, command === "ci" ? "check" : command, filters);
  const byPath = new Map([...packages.values()].map(pkg => [pkg.dir, pkg.name + "#build"]));
  function build(dir) {
    const label = byPath.get(dir);
    if (!label || !targets.has(label)) throw Error("Unknown prerequisite " + dir);
    return label;
  }
  if (command === "ci") {
    for (const [name, check] of Object.entries(config.checks ?? {})) {
      const label = "ci#" + name;
      const dependencies = check.after ? check.after.map(build) : [...byPath.values()];
      targets.set(label, { label, dependencies, check, attrs: {} });
    }
    if (config.tests) {
      const dependencies = [build(config.tests.dir)];
      for (const name of config.tests.after ?? []) {
        if (!targets.has("ci#" + name)) throw Error("Unknown suite prerequisite " + name);
        dependencies.push("ci#" + name);
      }
      targets.set("ci#tests", { label: "ci#tests", dependencies, suite: config.tests, attrs: {} });
    }
  }
  return { packages, targets };
}
export { discover } from "./init.mjs";
export { analyze } from "./profile.mjs";
export { optimize, compareRuns } from "./optimize.mjs";
