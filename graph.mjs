import { dirname } from "node:path";
import { readFileSync } from "node:fs";
import { checkedPath, readConfig } from "./config.mjs";

const json = path => JSON.parse(readFileSync(path, "utf8"));

export function workspaces(config = readConfig()) {
  const packages = new Map();
  const roots = json("package.json").workspaces;
  const patterns = roots?.packages ?? roots;
  if (!Array.isArray(patterns)) throw Error("Expected Bun workspaces in package.json");
  for (const pattern of patterns) {
    for (const path of new Bun.Glob(pattern + "/package.json").scanSync(".")) {
      const { name, scripts = {}, dependencies, devDependencies, optionalDependencies } = json(path);
      if (!name || packages.has(name)) throw Error("Missing or duplicate workspace name in " + path);
      const deps = Object.keys({ ...dependencies, ...devDependencies, ...optionalDependencies });
      const dir = checkedPath(dirname(path));
      const rule = config.packages?.[dir] ?? {};
      packages.set(name, { name, dir, scripts, deps: [...new Set(deps)], rule });
    }
  }
  const dirs = new Map([...packages.values()].map(p => [p.dir, p.name]));
  for (const dir of Object.keys(config.packages ?? {})) if (!dirs.has(dir) && config.packages[dir].optional !== true) throw Error("Unknown workspace " + dir);
  for (const pkg of packages.values()) {
    pkg.deps = pkg.deps.filter(name => packages.has(name));
    for (const path of pkg.rule.after ?? []) {
      if (!dirs.has(path)) throw Error("Unknown build prerequisite " + path);
      if (!pkg.deps.includes(dirs.get(path))) pkg.deps.push(dirs.get(path));
    }
    if (pkg.rule.prepare && !pkg.scripts[pkg.rule.prepare]) throw Error("Missing script " + pkg.rule.prepare + " in " + pkg.dir);
    for (const output of outputDirs(pkg)) {
      if ([...dirs.keys()].some(dir => dir === output || dir.startsWith(output + "/"))) throw Error("Nested package under " + output);
    }
  }
  return packages;
}

export function plan(packages, command, filters = []) {
  const selected = new Set();
  const expanded = new Set();
  const excluded = new Set();
  const targets = new Map();
  function select(pkg, transitive) {
    if (expanded.has(pkg.name)) return;
    selected.add(pkg.name);
    if (!transitive) return;
    expanded.add(pkg.name);
    for (const dep of pkg.deps) select(packages.get(dep), true);
  }
  for (const filter of filters) {
    const name = filter.replace(/^!/, "").replace(/\.\.\.$/, "");
    const pkg = packages.get(name) ?? [...packages.values()].find(p => "./" + p.dir === name);
    if (!pkg) throw Error("Unknown workspace filter " + filter);
    if (filter.startsWith("!")) excluded.add(pkg.name);
    else select(pkg, filter.endsWith("..."));
  }
  if (!selected.size) for (const name of packages.keys()) selected.add(name);

  function add(name, task) {
    if (excluded.has(name)) return [];
    const pkg = packages.get(name);
    const label = name + "#" + task;
    if (targets.has(label)) return [label];
    if (task !== "build" && !pkg.scripts[task]) return [];
    const target = { label, pkg, task, attrs: {}, dependencies: [] };
    targets.set(label, target);
    if (task === "doc:documenter") target.dependencies = add(name, "doc:extractor");
    else if (["test", "doc", "doc:extractor"].includes(task)) target.dependencies = add(name, "build");
    else target.dependencies = pkg.deps.flatMap(dep => add(dep, "build"));
    return [label];
  }
  for (const name of selected) {
    for (const task of command === "check" ? ["build", "lint"] : [command]) add(name, task);
  }
  const visited = new Set(), stack = new Set();
  function visit(label) {
    if (stack.has(label)) throw Error("Workspace cycle through " + label);
    if (visited.has(label)) return;
    stack.add(label);
    for (const dep of targets.get(label).dependencies) visit(dep);
    stack.delete(label);
    visited.add(label);
  }
  for (const label of targets.keys()) visit(label);
  return targets;
}

export function outputDirs(pkg) {
  return (pkg.rule.outputs ?? ["dist"]).map(path => checkedPath(pkg.dir + "/" + path));
}
