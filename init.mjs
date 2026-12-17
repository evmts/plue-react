import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { checkedPath, configPath, readJson, validate } from "./config.mjs";
import { workspaces } from "./graph.mjs";

const examples = join(import.meta.dir, "examples");
function match(manifest) {
  const entry = readJson(join(examples, "index.json")).find(item => item.name === manifest.name);
  if (!entry) return;
  for (const [path, digest] of Object.entries(entry.sha256)) {
    const accepted = Array.isArray(digest) ? digest : [digest];
    if (!existsSync(checkedPath(path)) || !accepted.includes(new Bun.CryptoHasher("sha256").update(readFileSync(path)).digest("hex")))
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
  const { values } = parseArgs({ args, options: { write: { type: "boolean" }, generic: { type: "boolean" }, pin: { type: "string" } } });
  if (values.pin !== undefined) {
    if (!values.write || !/^@smthrs\/bun-workspace@https:\/\/codeload\.github\.com\/smithersai\/smithers\/tar\.gz\/[a-f0-9]{40}$/.test(values.pin))
      throw Error("Use --write with a pinned Smithers Bun workspace archive.");
    const manifest = readJson("package.json");
    if ([manifest.dependencies, manifest.devDependencies].some(d => d?.["@smthrs/bun-workspace"]))
      throw Error("Smithers is already installed. Omit --pin to keep the installed version.");
    if (!existsSync(checkedPath("bun.lock"))) throw Error("Expected bun.lock. Preview init without --pin first.");
  }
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
  const ignore = checkedPath(".gitignore");
  const before = existsSync(ignore) ? readFileSync(ignore, "utf8") : "";
  if (values.pin) {
    // Let the project's package manager preserve its lock format and resolution.
    // Do not populate node_modules or execute lifecycle scripts during setup.
    const install = Bun.spawnSync([process.execPath, "add", "--dev", "--ignore-scripts", "--lockfile-only", values.pin],
      { stdout: "pipe", stderr: "pipe" });
    if (install.exitCode !== 0) throw Error("Unable to pin Smithers: " + install.stderr.toString());
    if (readJson("package.json").devDependencies?.["@smthrs/bun-workspace"] !== values.pin.slice(values.pin.indexOf("https:")))
      throw Error("Check the Smithers package pin in package.json");
  }
  writeFileSync(configPath, text, { flag: "wx" });
  if (!/^\/?\.smithers-cache\/?$/m.test(before))
    appendFileSync(ignore, (before && !before.endsWith("\n") ? "\n" : "") + "/.smithers-cache/\n");
  console.log("Created " + configPath + " and verified the plan. No CI workflow changed.");
  if (values.pin) console.log("Run bun install --frozen-lockfile before using the CLI.");
  console.log("For onboarding in an isolated trusted copy, run bun run smithers-bun optimize --jobs=4.");
  if (config.tests) console.log("After an edit run bun run smithers-bun affected. Inspect selection with --dry-run --explain.");
}
