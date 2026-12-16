import { cacheDir, optionalJson } from "./config.mjs";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";

function unborn() {
  const status = spawnSync("git", ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (status.error) throw status.error;
  if (status.status === 0) return false;
  if (status.status === 1) return true;
  throw Error("Cannot resolve HEAD: " + status.stderr);
}

export function changes(base, committedOnly = false) {
  const git = args => execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 << 20 })
    .split("\0").filter(file => file && !file.startsWith(cacheDir + "/"));
  if (base === "HEAD" && !committedOnly && unborn())
    return git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
  const revision = git(["rev-parse", "--verify", "--end-of-options", base + "^{commit}"])[0].trim();
  if (committedOnly) return git(["diff", "--name-only", "--no-renames", "-z", revision, "HEAD", "--"]);
  return [...new Set([
    ...git(["diff", "--name-only", "--no-renames", "-z", revision, "--"]),
    ...git(["ls-files", "-z", "--others", "--exclude-standard"]),
  ])];
}

// Only syntax is reusable. The same import can resolve to a new file after
// an edit to tsconfig, a package manifest, or a sibling on disk.
async function syntaxCache(ts, scan) {
  const path = ".smithers-cache/web-syntax.json";
  const hash = text => new Bun.CryptoHasher("sha256").update(text).digest("hex");
  const version = ts.version + ":" + hash(readFileSync(import.meta.dir + "/impact-graph.mjs"));
  const saved = optionalJson(path);
  const previous = saved?.version === version && typeof saved.data === "string" &&
    saved.digest === hash(saved.data) ? JSON.parse(saved.data) : {};
  const rows = {};
  let misses = 0;
  function parse(ts, file, text) {
    const digest = hash(text);
    const row = previous[file];
    if (row?.digest === digest) {
      rows[file] = row;
      return { ...row, imports: new Map(row.imports) };
    }
    misses++;
    const syntax = scan(ts, file, text);
    rows[file] = { ...syntax, digest, imports: [...syntax.imports] };
    return syntax;
  }
  async function save() {
    if (!misses && Object.keys(previous).length === Object.keys(rows).length) return;
    const data = JSON.stringify(rows);
    const tmp = path + "." + process.pid;
    await Bun.write(tmp, JSON.stringify({ version, digest: hash(data), data }), { createPath: true });
    renameSync(tmp, path);
  }
  return { parse, save };
}

// Keep the public selection API small. The CLI can also show reasons with --explain.
export async function impacted(tests, changed, root) {
  return (await explain(tests, changed, root)).selected;
}

export async function explain(tests, changed, root) {
  if (!changed.length) return { selected: [], reasons: new Map() };
  try {
    const global = changed.find(path => ["smithers.bun.json", "bun.lock", "bunfig.toml", "package.json", "tsconfig.base.json",
      root + "/bunfig.toml", root + "/tsconfig.json", root + "/package.json"].includes(path));
    if (global) return { selected: [...tests], full: global + " is shared by every test", reasons: new Map() };
    const [{ default: ts }, { buildGraph, scan, select }, { workspaces, outputDirs }] = await Promise.all([
      import("typescript"), import("./impact-graph.mjs"), import("./graph.mjs"),
    ]);
    const manifest = await Bun.file("package.json").json();
    const workspace = manifest.workspaces ? workspaces() : new Map();
    const outputs = [...workspace.values()].flatMap(pkg => outputDirs(pkg).map(dir => [dir, pkg.name]));
    // Bun preloads these into every test process started under either directory.
    const shared = [];
    for (const dir of new Set([".", root])) {
      const file = resolve(dir, "bunfig.toml");
      if (!existsSync(file)) continue;
      const config = Bun.TOML.parse(readFileSync(file, "utf8"));
      for (const entry of [config.preload, config.test?.preload].flat()) if (typeof entry === "string") shared.push(resolve(dir, entry));
    }
    const owner = [...workspace.values()].find(pkg => pkg.dir === root);
    const buildExcludes = (owner?.rule.exclude ?? []).map(path => root + "/" + path);
    const cache = owner ? await syntaxCache(ts, scan) : undefined;
    const modules = buildGraph(ts, [...tests, ...shared], { root, workspace, outputs, parse: cache?.parse });
    await cache?.save().catch(error => console.warn("Could not save the syntax cache", error.message));
    return select(modules, tests, changed, { root, workspace, buildExcludes, shared });
  } catch (error) {
    return { selected: [...tests], full: "impact analysis failed (" + (error?.message ?? error) + ")", reasons: new Map() };
  }
}

// Deterministic largest-first partitioning lets separate machines share the
// same plan. Each worker pulls the next file when its child process exits.
export function shard(files, partition, weight) {
  if (!/^\d+\/\d+$/.test(partition)) throw Error("Expected --shard=index/count");
  const [index, count] = partition.split("/").map(Number);
  if (index < 1 || index > count || count > 1024) throw Error("Invalid shard " + partition);
  const buckets = Array.from({ length: count }, () => ({ files: [], load: 0 }));
  const weighted = files.map(file => ({ file, size: weight(file) }));
  for (const { file, size } of weighted.sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1))) {
    const bucket = buckets.reduce((a, b) => a.load <= b.load ? a : b);
    bucket.files.push(file);
    bucket.load += Math.max(size, 1);
  }
  return buckets[index - 1].files;
}

// Surface parser errors before starting Rust, webpack, or the install step in
// CI. The full compilers still run. No type or bundle check is waived here.
export function syntaxCheck(paths) {
  const parsers = new Map();
  for (const file of paths) {
    if (!/^(packages|apps|tests)\/.*\.[jt]sx?$/.test(file) ||
        /\/dist\/|\/node_modules\/|\.d\.ts$/.test(file) || !existsSync(file)) continue;
    const loader = file.split(".").pop();
    if (!parsers.has(loader)) parsers.set(loader, new Bun.Transpiler({ loader }));
    try {
      parsers.get(loader).transformSync(readFileSync(file, "utf8"));
    } catch (error) {
      console.error("Syntax check failed in " + file);
      throw error;
    }
  }
}

// Check tracked edits as soon as Git reports them, even while it is still
// looking for new files. Both queries must succeed before a build starts.
export async function checkEdits() {
  if (unborn()) return syntaxCheck(changes("HEAD"));
  await Promise.all([["diff", "--name-only", "--no-renames", "-z", "HEAD"],
    ["ls-files", "-z", "--others", "--exclude-standard"]].map(async args => {
    const git = Bun.spawn(["git", ...args, "--", "packages", "apps", "tests"], { stdout: "pipe", stderr: "inherit" });
    const files = await new Response(git.stdout).text();
    if (await git.exited) throw Error("Could not enumerate changed files");
    syntaxCheck(files.split("\0"));
  }));
}

if (import.meta.main) {
  syntaxCheck(changes(process.argv[2] ?? "HEAD"));
}
