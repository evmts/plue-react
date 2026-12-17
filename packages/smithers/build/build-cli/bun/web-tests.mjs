import { join, resolve } from "node:path";
import { availableParallelism, tmpdir } from "node:os";
import { mkdtempSync, rmSync, statSync, mkdirSync, renameSync } from "node:fs";
import { parseArgs } from "node:util";
import { writeProfile } from "./profile.mjs";
import { changes, explain, shard } from "./impact.mjs";
import { readConfig, optionalJson, checkedPath } from "./config.mjs";

const started = performance.now();
const { values } = parseArgs({ args: process.argv.slice(2), options: {
  profile: { type: "string" }, "offline-key": { type: "string" }, explain: { type: "boolean" }, affected: { type: "boolean" }, base: { type: "string", default: "HEAD" },
  order: { type: "string", default: "optimistic" },
  jobs: { type: "string" }, shard: { type: "string", default: "1/1" },
  "dry-run": { type: "boolean" }, prebuilt: { type: "boolean" },
} });
if (values.profile === "optimization") throw Error("Reserved optimization report name");
const jobs = Number(values.jobs ?? Math.min(8, availableParallelism()));
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 128) throw Error("Expected --jobs=1..128");
const { tests: suite, testWrapper } = readConfig();
const command = testWrapper ? ["bash", resolve(checkedPath(testWrapper)), process.execPath] : [process.execPath];
if (!suite?.files?.length) throw Error("Define tests.dir and tests.files in smithers.bun.json");
const root = checkedPath(suite.dir);
const tests = [...new Set(suite.files.flatMap(pattern =>
  [...new Bun.Glob(root + "/" + pattern).scanSync(".")].map(checkedPath)))];
if (!tests.length) throw Error("No tests matched in " + root);
const env = { ...suite.env, ...process.env };
function privateHome(home) {
  return { ...env, HOME: home, USERPROFILE: home, SMITHERS_HOME_VAR: suite.home ?? "",
    ...(suite.home ? { [suite.home]: home } : {}) };
}
let changed;
if (values.affected || values.order === "optimistic") {
  try { changed = changes(values.base, !values.affected && process.env.GITHUB_ACTIONS === "true"); }
  catch (error) {
    if (values.affected) throw error;
    console.warn("Change list unavailable. Keeping the full test queue.", error.message);
  }
}
if (values.explain && !values.affected) throw Error("--explain requires affected");
const impact = values.affected ? await explain(tests, changed, root) : undefined;
const selected = impact?.selected ?? tests;
// Partition by a checkout-stable weight so different machines agree. Local
// timing history can change execution order, never which shard owns a file.
const sizes = new Map(selected.map(file => [file, statSync(file).size]));
const partition = shard(selected, values.shard, file => sizes.get(file));
const historyFile = ".smithers-cache/web-" + values.shard.replace("/", "-") + ".json";
const history = optionalJson(historyFile) ?? {};
const estimate = file => history?.[file]?.duration ?? (100 + sizes.get(file) / 50);
if (!["optimistic", "default"].includes(values.order)) throw Error("Unknown order " + values.order);
const priority = file => history[file]?.failed ? 2 : changed?.includes(file) ? 1 : 0;
const queue = values.order === "optimistic" ? partition.sort((a, b) =>
  priority(b) - priority(a) || estimate(b) - estimate(a)) : partition;
const receipt = values["offline-key"] && !values.affected && values.prebuilt && values.shard === "1/1"
  ? await import("./receipts.mjs").then(m => m.offlineReceipt(values["offline-key"], queue, suite)).catch(error => {
      console.warn("Ignoring offline results", error.message);
    }) : undefined;
const files = queue.filter(file => !receipt?.hits.has(file));

console.log("Bun: " + files.length + "/" + tests.length + " files, shard " + values.shard + ", " + jobs + " workers");
if (values.explain) {
  if (impact.full) console.log("Running every file because " + impact.full);
  else for (const file of files) console.log(file + " — " + impact.reasons.get(file).join(", "));
}
if (values["dry-run"]) {
  if (!values.explain || impact.full) console.log(files.join("\n"));
  process.exit(0);
}

async function run(args) {
  const child = Bun.spawn([process.execPath, join(import.meta.dir, "cli.mjs"), ...args], { stdout: "inherit", stderr: "inherit" });
  if (await child.exited !== 0) process.exit(1);
}
if (!values.prebuilt) {
  const args = values.affected ? ["check"] : ["build", "--filter=./" + root + "..."];
  if (values.profile) args.push("--profile=" + values.profile + "-build");
  args.push("--prepare", "--jobs=" + jobs);
  await run(args);
}

// Each file gets fresh globals, mocks and a private HOME. Drain both pipes
// while the process runs and report failures immediately, even in a long batch.
const timings = {};
const elapsed = () => Math.round(performance.now() - started);
let firstFailure;
async function capture(stream, file) {
  let log = "";
  for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
    log += chunk;
    if (firstFailure === undefined && /\(fail\)/.test(log)) {
      firstFailure = elapsed();
      console.error("First failure after " + firstFailure + "ms in " + file + "\n" + log);
    }
  }
  return log;
}

const counts = { PASS: 0, SKIP: 0, FAIL: 0 };
const cases = { pass: 0, skip: 0, fail: 0 };
const passes = [];
const outcomes = [];
for (const [file, count] of receipt?.hits ?? []) {
  outcomes.push([file, count, 0]);
  cases.pass += count;
  counts.PASS++;
  console.log("REUSED " + file);
}
let next = 0;
// Bun normally keeps compiled dependencies beneath HOME. Reuse only the
// compiler's content cache for this invocation, never the home or verdict.
const transpiler = mkdtempSync(join(tmpdir(), "smithers-bun-compile."));
// Avoid three extra processes per file (bash, mktemp, rm) while preserving
// run-private-tests.sh's contract. Never share a HOME, even within one worker.
async function isolatedTest(file) {
  const home = mkdtempSync(join(tmpdir(), "smithers-bun-tests."));
  try {
    const child = Bun.spawn([...command, "test", "./" + file.slice(root.length + 1)], {
      cwd: root, stdout: "pipe", stderr: "pipe",
      env: {
        ...privateHome(home),
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpiler,
        BUN_JSC_useConcurrentJIT: "0",
      },
    });
    return await Promise.all([child.exited, capture(child.stdout, file), capture(child.stderr, file)]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
async function worker() {
  while (next < files.length) {
    const file = files[next++];
    const start = performance.now();
    const [status, stdout, stderr] = await isolatedTest(file);
    const log = stdout + stderr;
    for (const [, count, kind] of log.matchAll(/^\s*(\d+) (pass|skip|fail)\s*$/gm)) cases[kind] += Number(count);
    const result = status ? "FAIL" : /\b0 pass\b/.test(log) && /\b[1-9]\d* skip\b/.test(log) ? "SKIP" : "PASS";
    const passed = Number(log.match(/^\s*(\d+) pass\s*$/m)?.[1]);
    outcomes.push([file, passed || 0, Number(log.match(/^\s*(\d+) skip\s*$/m)?.[1] ?? 0)]);
    if (!status && passed > 0 && !/^\s*[1-9]\d* skip/m.test(log) && !file.includes(".integration.")) passes.push([file, passed]);
    counts[result]++;
    timings[file] = { duration: Math.round(performance.now() - start), failed: status !== 0 };
    if (status) firstFailure ??= elapsed();
    console.log(result + " " + file);
    if (result === "FAIL") console.error("::error file=" + file + "::Bun test failed");
    if (result !== "PASS" || process.env.GITHUB_ACTIONS) console.log("::group::" + file + "\n" + log + "\n::endgroup::");
  }
}
// Bun 1.4 creates a new global object and module registry for each file.
// Keep the process boundary for small queues and for older runtimes.
async function parallel() {
  const dir = mkdtempSync(join(tmpdir(), "smithers-bun-tests."));
  try {
    const report = join(dir, "results.xml");
    const paths = files.map(file => "./" + file.slice(root.length + 1));
    const child = Bun.spawn([...command, "test", "--parallel=" + jobs, "--isolate",
      "--preload", join(import.meta.dir, "private-home.mjs"), "--reporter=junit",
      "--reporter-outfile=" + report, ...paths], {
      cwd: root, stdout: "inherit", stderr: "pipe",
      env: {
        ...privateHome(dir), SMITHERS_TEST_ROOT: dir,
        BUN_RUNTIME_TRANSPILER_CACHE_PATH: transpiler, BUN_JSC_useConcurrentJIT: "0",
      },
    });
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      if (chunk.includes("(fail)")) firstFailure ??= elapsed();
      process.stderr.write(chunk);
    }
    const exit = await child.exited;
    const pending = new Set(files);
    const xml = await Bun.file(report).text();
    // Bun writes one top-level suite per test file, then nested describe blocks.
    for (const [, path, total, failures, skipped, seconds] of xml.matchAll(
      /^  <testsuite name="[^"]*" file="([^"]+)" tests="(\d+)" assertions="\d+" failures="(\d+)" skipped="(\d+)" time="([\d.]+)"/gm)) {
      const file = root + "/" + path;
      if (!pending.delete(file)) throw Error("Unexpected or duplicate suite: " + file);
      outcomes.push([file, Number(total) - Number(failures) - Number(skipped), Number(skipped)]);
      cases.pass += Number(total) - Number(failures) - Number(skipped);
      cases.skip += Number(skipped);
      cases.fail += Number(failures);
      const result = Number(failures) ? "FAIL" : Number(skipped) && total === skipped ? "SKIP" : "PASS";
      if (result === "PASS" && Number(skipped) === 0 && Number(total) && !file.includes(".integration.")) passes.push([file, Number(total)]);
      counts[result]++;
      timings[file] = { duration: Math.round(Number(seconds) * 1000), failed: result === "FAIL" };
      console.log(result + " " + file);
      if (result === "FAIL") console.error("::error file=" + file + "::Bun test failed");
    }
    if (pending.size) throw Error("Missing test reports for " + [...pending].join(", "));
    if (exit !== 0) {
      firstFailure ??= elapsed();
      process.exitCode = 1;
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  if (files.length > jobs && Bun.semver.satisfies(Bun.version, ">=1.4.1")) await parallel();
  else await Promise.all(Array.from({ length: Math.min(files.length, jobs) }, worker));
} finally {
  rmSync(transpiler, { recursive: true, force: true });
}
mkdirSync(".smithers-cache", { recursive: true });
const tmp = historyFile + "." + process.pid;
await Bun.write(tmp, JSON.stringify({ ...history, ...timings }));
renameSync(tmp, historyFile);
console.log("Wall " + elapsed() + "ms" + (firstFailure === undefined ? "" : ", first failure " + firstFailure + "ms"));
console.log("Passed " + counts.PASS + ", skipped " + counts.SKIP + ", failed " + counts.FAIL);
console.log("Bun cases " + JSON.stringify(cases));
if (counts.FAIL) process.exitCode = 1;
else if (!process.exitCode && receipt && passes.length) await receipt.save([...receipt.hits, ...passes]);
if (values.profile && !process.exitCode) writeProfile(values.profile, {
  executed: files.length, reused: queue.length - files.length, cases,
  outcomes: outcomes.sort(([a], [b]) => a.localeCompare(b)),
});
