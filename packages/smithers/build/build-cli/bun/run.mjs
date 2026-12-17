import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { cacheDir, checkedPath, configPath, localPath, readConfig, readJson } from "./config.mjs";
import { outputDirs } from "./graph.mjs";
import { workspacePlan } from "./index.mjs";
import { checkEdits } from "./impact.mjs";
import { build, parallel, run } from "./adapters.mjs";
import { analyze, profilePath, writeProfile } from "./profile.mjs";
import { testModule, canReachTests } from "./tsup.mjs";

const { values, positionals: [action, ...extra] } = parseArgs({
  args: process.argv.slice(2), allowPositionals: true,
  options: {
    profile: { type: "string" }, "refresh-checks": { type: "boolean" },
    incremental: { type: "boolean" }, base: { type: "string", default: "HEAD" },
    prepare: { type: "boolean" }, filter: { type: "string", multiple: true },
    jobs: { type: "string", default: "10" }, force: { type: "boolean" }, "dry-run": { type: "boolean" },
  },
});
if (extra.length || !["ci", "build", "check", "lint", "dev", "test", "doc", "doc:documenter"].includes(action)) {
  throw Error("Unknown command. See smithers-bun --help");
}
const jobs = Number(values.jobs);
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 128) throw Error("Expected --jobs=1..128");
const ci = action === "ci";
const incremental = !!values.incremental;
if (incremental && !ci) throw Error("--incremental requires ci");
const profile = values.profile;
if (profile === "optimization") throw Error("Reserved optimization report name");
if (profile !== undefined) profilePath(profile);
const rows = [];
const config = readConfig();
if (ci && !config.tests && !Object.keys(config.checks ?? {}).length)
  throw Error("No CI checks configured. Use check for builds and lint or configure tests or checks.");
const { packages, targets } = workspacePlan(action, values.filter, config);
const graph = [...targets.values()];
if (values["dry-run"]) {
  console.log(JSON.stringify(graph.map(({ label, dependencies }) => ({ label, dependencies })), null, 2));
  process.exit(0);
}
if ((ci || action === "check") && existsSync(".git")) await checkEdits();
const root = process.cwd();
if (existsSync(cacheDir) && (await import("node:fs")).lstatSync(cacheDir).isSymbolicLink()) throw Error("Unsafe cache directory");
const hash = bytes => new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
const digest = path => hash(readFileSync(path));

function declared(patterns = []) {
  const inputs = {};
  for (const pattern of patterns) {
    localPath(pattern);
    for (const file of new Bun.Glob(pattern).scanSync({ cwd: root, dot: true })) {
      if (file.split("/").some(p => ["node_modules", ".git", cacheDir].includes(p))) continue;
      inputs[file] = digest(file);
    }
  }
  return inputs;
}

function sources(pkg, task) {
  const { dir, rule, scripts } = pkg;
  const files = declared(rule.inputs);
  const exclude = new Set([...outputDirs(pkg), ...[...packages.values()].map(p => p.dir),
    ...(task === "build" ? rule.exclude ?? [] : []).map(path => dir + "/" + path)]);
  let explicit = task === "build" && ["tsup", "declarations"].includes(rule.compiler) && scripts.build?.startsWith("tsup") && existsSync(dir + "/tsup.config.ts");
  const tests = [];
  function walk(folder) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      const path = folder + "/" + entry.name;
      if (exclude.has(path) || ["node_modules", ".turbo", ".git", cacheDir].includes(entry.name)) continue;
      if (entry.isDirectory()) { walk(path); continue; }
      if (!entry.isFile()) throw Error("Undeclared link in build inputs " + path);
      const bytes = readFileSync(path);
      files[path] = hash(bytes);
      if (!explicit || !/\.[cm]?[jt]sx?$/.test(path)) continue;
      if (path.endsWith(".test.ts") && testModule(bytes.toString())) tests.push(path);
      else if (canReachTests(bytes.toString()) ||
        (path.endsWith("/tsup.config.ts") && /\.test\.|\*\*/.test(bytes.toString()))) explicit = false;
    }
  }
  walk(dir);
  if (explicit) for (const path of tests) delete files[path];
  return files;
}

async function version(cmd) {
  const child = Bun.spawn([cmd, "--version"], { stdout: "pipe", stderr: "inherit" });
  const result = await new Response(child.stdout).text();
  if (await child.exited) throw Error("Cannot determine " + cmd + " version");
  return result.trim();
}

const tools = new Set(["node"]);
for (const { pkg } of graph) for (const tool of pkg?.rule.tools ?? []) tools.add(tool);
const [versions, bundle] = await Promise.all([
  Promise.all([...tools].map(async tool => [tool, await version(tool)])).then(Object.fromEntries),
  Bun.build({ entrypoints: [join(import.meta.dir, "runtime.mjs")], target: "bun" }),
]);
if (!bundle.success) throw new AggregateError(bundle.logs, "Could not load Smithers");
const {
  schedule, keyOf, openCache, captureOutDir, decodeManifest, materializeManifest,
  treeMatchesManifest, verifyManifestBlobs,
} = await import(URL.createObjectURL(bundle.outputs[0]));
const modules = readdirSync(import.meta.dir).filter(f => !f.endsWith(".test.mjs") && /\.[cm]js$/.test(f)).sort();
const environment = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(NODE_OPTIONS|NODE_ENV|CI|SOURCE_DATE_EPOCH|BUILD_SETUP_ENABLED|RUSTFLAGS|RUSTUP_TOOLCHAIN|CARGO_PROFILE_.*|CARGO_TARGET_.*|CARGO_ENCODED_RUSTFLAGS|RUSTC_.*|REACT_APP_.*|BROWSERSLIST_ENV|PUBLIC_URL|INLINE_RUNTIME_CHUNK|IMAGE_INLINE_SIZE_LIMIT|DISABLE_ESLINT_PLUGIN|ESLINT_NO_DEV_ERRORS|TSC_COMPILE_ON_ERROR)$/.test(key)
  || config.env?.includes(key)).sort());
// Bun mirrors local versions into the lock. They already belong to the
// owning manifest. Keep third-party resolution and integrity global.
function lockDigest() {
  if (!existsSync("bun.lock")) return;
  const raw = readFileSync("bun.lock", "utf8");
  let lock;
  try { lock = Bun.JSONC.parse(raw); }
  catch (error) {
    console.warn("Using full lock digest", error.message);
    return hash(raw);
  }
  if (lock?.lockfileVersion !== 1 || lock.configVersion !== 0 || !lock.packages) return hash(raw);
  for (const { name, dir } of packages.values()) {
    const entry = lock.workspaces?.[dir];
    if (entry?.name !== name || lock.packages[name]?.[0] !== name + "@workspace:" + dir) continue;
    const manifest = JSON.parse(readFileSync(dir + "/package.json", "utf8"));
    if (entry.version === manifest.version) delete entry.version;
  }
  return hash(JSON.stringify(lock));
}

const shared = {
  lock: lockDigest(),
  engine: hash(JSON.stringify([bundle.outputs[0].hash, ...modules.map(f => digest(join(import.meta.dir, f)))])),
  bun: Bun.revision, node: versions.node, platform: process.platform, arch: process.arch, environment,
  files: declared(["package.json", configPath, "bun.lockb", "bunfig.toml", "tsconfig*.json",
    ".eslintrc*", "eslint.config.*", ...(config.testWrapper ? [checkedPath(config.testWrapper)] : []), ".env*", ...(config.inputs ?? [])]),
};
const keys = new Map();
const cache = await openCache({ workspaceRoot: root, cacheDirectory: cacheDir });
const reuse = !values.force && !process.env.BUILD_PATH && !process.env.ANALYZE;
let hits = 0, ran = 0, restored = 0;

async function restore(key, dirs, row) {
  const record = await cache.get(key);
  if (!record?.exitOk || record.key !== key || !Array.isArray(record.output) || record.output.length !== dirs.length) return false;
  const changed = [];
  for (const [i, dir] of dirs.entries()) {
    const tree = decodeManifest(record.output[i]);
    if (tree?.outDir !== dir) return false;
    if (await treeMatchesManifest(root, tree)) {
      if (await verifyManifestBlobs(root, cacheDir, tree)) return false;
      changed.push(tree);
    }
  }
  for (const tree of changed) await materializeManifest(root, cacheDir, tree);
  if (changed.length) { restored++; row.restored = true; }
  return record.output;
}

async function save(label, key, output) {
  await cache.put(key, { label, key, target: output.length ? "Shell.Build" : "Shell.Test", exitOk: true,
    output, storedAt: new Date().toISOString() }, { shared: false });
}

// Source checks can read packages unrelated to their build prerequisites.
// Include manifests for inherited Node floors and even newly added workspaces.
function workspaceSources(inputs) {
  function visit(dir) {
    if (!existsSync(checkedPath(dir))) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const file = dir + "/" + entry.name;
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      if (entry.isDirectory()) visit(file);
      else if (entry.isFile()) inputs[file] = digest(file);
      else throw Error("Undeclared link in source inputs " + file);
    }
  }
  for (const { dir } of packages.values()) {
    const path = checkedPath(dir + "/package.json");
    inputs[path] = digest(path);
    visit(dir + "/src");
  }
}

async function execute(label, row) {
  const { check, suite, pkg, task, dependencies } = targets.get(label);
  const layers = dependencies.map(dep => keys.get(dep));
  function identity(inputs, options = {}) {
    return keyOf({ body: { label, shared, ...options }, inputs, layers, capabilities: [] });
  }
  if (suite) {
    const args = [process.execPath, join(import.meta.dir, "web-tests.mjs"), "--prebuilt", "--base=" + values.base,
      "--jobs=" + Math.min(jobs, availableParallelism())];
    if (incremental && reuse && suite.offline === true) args.push("--offline-key=" + identity({}));
    const id = "suite-" + crypto.randomUUID();
    if (profile) args.push("--profile=" + id);
    await run(args);
    if (profile) {
      row.tests = readJson(profilePath(id));
      const { executed, reused } = row.tests;
      row.status = !executed ? "hit" : reused ? "partial" : "ran";
      row.reason = !suite.offline ? "reuse not declared" : !incremental || !reuse ? "reuse disabled"
        : reused ? executed ? "integration or skipped files" : "verified suite" : "no eligible receipt";
    }
    return;
  }
  if (check) {
    const inputs = declared(check.inputs);
    if (check.workspaceSources) workspaceSources(inputs);
    const key = identity(inputs, { check, runtime: hash(JSON.stringify([root, Object.entries(process.env).sort()])) });
    keys.set(label, key);
    const offline = incremental && reuse && check.offline === true;
    if (offline && !values["refresh-checks"] && await restore(key, [], row)) {
      row.status = "hit";
      row.reason = "verified check";
      console.log("[smithers] verified " + label);
      return;
    }
    row.reason = !check.offline ? "reuse not declared" : !offline ? row.reason :
      values["refresh-checks"] ? "forced" : "no verified result";
    await parallel(check.run.map(argv => run(argv)));
    if (offline) await save(label, key, []);
    return;
  }

  const prepare = (ci || values.prepare) && pkg.rule.prepare;
  const compiler = incremental && pkg.rule.compiler;
  const inputs = sources(pkg, task);
  const key = identity(inputs, { prepare: prepare || null, compiler: compiler || null,
    versions: (pkg.rule.tools ?? []).map(t => versions[t]) });
  keys.set(label, key);
  if (!pkg.scripts[task]) {
    row.status = "empty";
    row.reason = "no script";
    return;
  }
  const dirs = task === "build" ? outputDirs(pkg) : [];
  const cacheable = ["build", "lint"].includes(task) && !process.env.BUILD_PATH && !process.env.ANALYZE;
  if (pkg.rule.clean && dirs.length && dirs.some(existsSync) &&
      execFileSync("git", ["--literal-pathspecs", "ls-files", "--", ...dirs]).length)
    throw Error("Refusing to replace tracked outputs in " + pkg.dir);
  let output = cacheable && reuse && await restore(key, dirs, row);
  if (output) {
    hits++;
    row.status = row.restored ? "restored" : "hit";
    row.reason = row.restored ? "output mismatch" : "verified result";
  } else {
    console.log("[smithers] run " + label);
    ran++;
    if (task === "build") {
      if (pkg.rule.clean) for (const path of dirs) {
        rmSync(checkedPath(path), { recursive: true, force: true });
      }
      await build(pkg, prepare, incremental, jobs, resolve(cacheDir, "compiler", hash(pkg.dir)), hash(JSON.stringify(shared)));
    } else {
      const prefix = task === "test" && config.testWrapper ? ["bash", resolve(config.testWrapper)] : [];
      const lint = task === "lint" && incremental && /^eslint --ext \.ts src\/?$/.test(pkg.scripts.lint) &&
        !pkg.scripts.prelint && !pkg.scripts.postlint;
      const flags = lint ? ["--cache", "--cache-strategy", "content", "--cache-location",
        resolve(cacheDir, "eslint-" + hash(JSON.stringify([pkg.dir, shared, layers])))] : [];
      await run([...prefix, "bun", "run", task, ...flags], pkg.dir);
    }
    if (cacheable) {
      for (const path of dirs) if (!existsSync(checkedPath(path))) throw Error(label + " did not produce " + path);
      output = await Promise.all(dirs.map(path => captureOutDir(root, cacheDir, path)));
      await save(label, key, output);
    }
  }
  if (output?.length) keys.set(label, identity(inputs, { key, output }));
}

try {
  await schedule(graph, action === "dev" ? Math.max(1, graph.length) : jobs, async label => {
    const start = performance.now();
    const row = { label, dependencies: targets.get(label).dependencies, startMs: Math.round(start),
      status: "ran", reason: values.force ? "forced" : reuse ? "no verified result" : "reuse disabled" };
    await execute(label, row);
    row.ms = Math.round(performance.now() - start);
    if (profile) rows.push(row);
    if (ci) console.log("[profile] " + label + " " + row.ms + "ms");
  });
  if (profile) writeProfile(profile, analyze(rows, Math.round(performance.now())));
  console.log("[smithers] " + ran + " ran, " + hits + " cached (" + restored + " restored)");
} finally {
  await cache.close();
}
