import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkedPath, configPath, readJson, validate } from "./config.mjs";
import { workspaces } from "./graph.mjs";

const examples = join(import.meta.dir, "examples");
function match(manifest) {
  const entry = readJson(join(examples, "index.json")).find(item => item.name === manifest.name);
  if (!entry) return;
  for (const [path, digest] of Object.entries(entry.sha256)) {
    if (!existsSync(checkedPath(path)) || new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex") !== digest)
      throw Error("The " + entry.name + " example differs at " + path + ". Review this change or use --generic.");
  }
  return entry;
}

// The generic path preserves explicit build edges, without interpreting
// arbitrary shell commands, enabling compiler substitutions or caching tests.
export function discover(generic = false) {
  const manifest = readJson("package.json");
  const entry = !generic && match(manifest);
  if (entry) {
    const text = readFileSync(join(examples, entry.config), "utf8");
    return { text, scope: "Bundled example " + entry.name + ". " + entry.scope };
  }
  const packages = workspaces({});
  const tasks = existsSync("turbo.json") ? Bun.JSONC.parse(readFileSync("turbo.json", "utf8")).tasks : {};
  const rules = {};
  for (const pkg of packages.values()) {
    const after = [];
    for (const dep of tasks?.[pkg.name + "#build"]?.dependsOn ?? []) {
      if (dep === "^build") continue;
      const parent = dep.endsWith("#build") && packages.get(dep.slice(0, -6));
      if (!parent) throw Error("Review unsupported Turbo dependency " + dep + " for " + pkg.name);
      after.push(parent.dir);
    }
    if (after.length) rules[pkg.dir] = { after };
  }
  return { text: JSON.stringify({ packages: rules }, null, 2) + "\n",
    scope: "Build and lint draft only. Verify dist outputs, prerequisites and shared inputs. Add checks or tests before using ci." };
}

export async function init(args) {
  const { values } = parseArgs({ args, options: { write: { type: "boolean" }, generic: { type: "boolean" } } });
  if (existsSync(configPath)) throw Error(configPath + " already exists. Use check --dry-run to inspect it.");
  const { text, scope } = discover(values.generic);
  const config = validate(JSON.parse(text));
  const { workspacePlan } = await import("./index.mjs");
  const { targets, packages } = workspacePlan("ci", [], config);
  console.error(scope);
  console.error(packages.size + " packages, " + targets.size + " targets. Setup runs no project scripts.");
  if (config.tests) {
    const { dir, files } = config.tests;
    const matched = new Set(files.flatMap(pattern => [...new Bun.Glob(dir + "/" + pattern).scanSync(".")]));
    if (!matched.size) throw Error("No tests found in " + dir);
    console.error(matched.size + " matching test files. Offline reuse and compiler changes require ci --incremental.");
  }
  if (!values.write) return process.stdout.write(text);
  writeFileSync(configPath, text, { flag: "wx" });
  console.log("Created " + configPath + ". Ignore /.smithers-cache/ before running builds.");
}
