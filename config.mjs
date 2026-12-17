import { existsSync, lstatSync, readFileSync } from "node:fs";

export const configPath = "smithers.bun.json";
export const cacheDir = ".smithers-cache";
export const readJson = path => JSON.parse(readFileSync(path, "utf8"));

export function optionalJson(file) {
  try { return readJson(file); }
  catch (error) {
    if (error.code === "ENOENT") return;
    if (!(error instanceof SyntaxError)) throw error;
    console.warn("[smithers] Rebuilding invalid JSON cache", file, error.message);
  }
}

export function localPath(path) {
  if (typeof path !== "string" || /[\\:\0]/.test(path) ||
      path.split("/").some(part => !part || [".", "..", ".git", "node_modules", cacheDir].includes(part))) {
    throw Error("Expected a relative workspace path, received " + JSON.stringify(path));
  }
  return path;
}

// Never let a restore or a clean follow a link outside the owning workspace.
export function checkedPath(path) {
  let base = ".";
  for (const part of localPath(path).split("/")) {
    base += "/" + part;
    try {
      if (lstatSync(base).isSymbolicLink()) throw Error("Unexpected symlink in output path " + base);
    } catch (error) {
      if (error.code === "ENOENT") break;
      throw error;
    }
  }
  return path;
}

function fields(value, names, key) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw Error("Expected object at " + key);
  for (const name of Object.keys(value)) if (!names.includes(name)) throw Error("Unknown option " + key + "." + name);
}

export function readConfig() {
  return validate(existsSync(configPath) ? readJson(configPath) : {});
}

export function validate(cfg) {
  fields(cfg, ["inputs", "env", "packages", "checks", "tests", "testWrapper"], configPath);
  for (const [dir, rule] of Object.entries(cfg.packages ?? {})) {
    localPath(dir);
    fields(rule, ["optional", "after", "outputs", "exclude", "inputs", "tools", "compiler", "prepare", "clean"], dir);
    for (const path of [...(rule.outputs ?? []), ...(rule.exclude ?? [])]) localPath(path);
    if (rule.outputs && !rule.outputs.length) throw Error("Expected at least one output for " + dir);
    if (rule.compiler && !["tsup", "declarations", "webpack", "react-app-rewired"].includes(rule.compiler))
      throw Error("Unknown compiler in " + dir);
  }
  if (cfg.testWrapper) localPath(cfg.testWrapper);
  if (cfg.tests) {
    fields(cfg.tests, ["dir", "files", "env", "home", "offline", "fixtures", "after"], "tests");
    localPath(cfg.tests.dir);
    if (!Array.isArray(cfg.tests.files) || !cfg.tests.files.length) throw Error("Specify tests.files");
    for (const path of [...(cfg.tests.files ?? []), ...(cfg.tests.fixtures ?? [])]) localPath(path);
    if (cfg.tests.home && !/^[A-Z][A-Z0-9_]*_HOME$/.test(cfg.tests.home)) throw Error("Invalid test home variable");
  }
  for (const [name, check] of Object.entries(cfg.checks ?? {})) {
    fields(check, ["run", "after", "inputs", "offline", "workspaceSources"], name);
    if (!/^[\w-]+$/.test(name) || name === "tests" || !Array.isArray(check.run) || !check.run.length ||
        check.run.some(cmd => !Array.isArray(cmd) || !cmd.length || cmd.some(arg => typeof arg !== "string")))
      throw Error("Expected a list of argv arrays for check " + name);
    if (check.workspaceSources !== undefined && typeof check.workspaceSources !== "boolean") throw Error("Expected boolean workspaceSources");
    if (check.offline && !check.inputs?.length) throw Error("Declare inputs for offline check " + name);
  }
  return cfg;
}
