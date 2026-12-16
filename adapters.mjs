import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { checkedPath } from "./config.mjs";

export async function run(argv, cwd = ".", env = process.env) {
  const child = Bun.spawn(argv, { cwd, env, stdout: "inherit", stderr: "inherit", stdin: "ignore" });
  if (await child.exited !== 0) throw Error("Failed in " + cwd + ": " + argv.join(" "));
}

export async function parallel(items) {
  const results = await Promise.allSettled(items);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
}

// Only replace recognized commands on an explicit CI opt-in. If scripts or
// lifecycle hooks change, the ordinary package command remains authoritative.
export async function build(pkg, prepare, incremental, jobs, cache, version) {
  const { dir, scripts, rule } = pkg;
  const script = scripts.build;
  const hook = task => scripts["pre" + task] || scripts["post" + task];
  const compiler = incremental && !hook("build") && rule.compiler;
  const tool = file => join(import.meta.dir, file);
  const out = checkedPath(dir + "/dist");
  if ((compiler === "tsup" || compiler === "declarations") && /^tsup(?: --entry [a-z0-9./-]+)*$/.test(script)) {
    if (compiler === "declarations") {
      await run(["bun", tool("declarations.mjs")], dir, { ...process.env, SMITHERS_COMPILER_CACHE: cache });
    } else await run(["bun", "--bun", "run", "build"], dir);
  } else if (compiler === "react-app-rewired" && script === "GENERATE_SOURCEMAP=false npx react-app-rewired build" &&
             existsSync(dir + "/config-overrides.js")) {
    await run(["bun", "run", "react-app-rewired", "build", "--config-overrides", tool("native.cjs")], dir,
      { ...process.env, GENERATE_SOURCEMAP: "false" });
  } else if (compiler === "webpack" &&
             script === "rimraf dist && cross-env NODE_ENV=production webpack --mode production --config webpack.config.cjs") {
    const env = { ...process.env, NODE_ENV: "production", SMITHERS_EMIT: join(cache, "emit"),
      SMITHERS_WEB_VERSION: version, SMITHERS_COMPILER_CACHE: cache };
    rmSync(out, { recursive: true, force: true });
    rmSync(env.SMITHERS_EMIT, { recursive: true, force: true });
    await run(["bun", tool("emit.cjs")], dir, env);
    const groups = jobs >= 3 ? ["esm", "cjs", "other"] : ["all"];
    // An optional additional single Webpack config writes a separate subdirectory.
    const extra = prepare && !hook(prepare) && /^rimraf dist\/([\w-]+) && cross-env NODE_ENV=production webpack --mode production --config ([\w.-]+\.cjs) && bun (scripts\/[\w.-]+\.ts)$/.exec(scripts[prepare]);
    if (extra) {
      env.SMITHERS_EXTRA_CONFIG = extra[2];
      env.SMITHERS_EXTRA_OUTPUT = extra[1];
      groups.push("extra");
    }
    const compile = group => run(["bun", "run", "webpack", "--mode", "production", "--config", tool("webpack.cjs"),
      "--env", "group=" + group], dir, env);
    for (let i = 0; i < groups.length; i += jobs) await parallel(groups.slice(i, i + jobs).map(compile));
    if (extra) return run(["bun", extra[3]], dir);
  } else await run(["bun", "run", "build"], dir);
  if (prepare) await run(["bun", "run", prepare], dir);
}
