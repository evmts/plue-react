// CI only. Check all reachable sources in one TypeScript program, then let
// tsup bundle those declarations along with the regular JS builds. Keep the
// compiler state and its unbundled declarations together, outside dist.
import { readFileSync, rmSync, renameSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const local = createRequire(resolve("package.json"));
const ts = local("typescript");
const { build } = local("tsup");
const config = (await import(resolve("tsup.config.ts"))).default;
const script = local("./package.json").scripts.build;
const override = script.split(" --entry ").slice(1);
const entries = override.length ? override : config.entry;
if (config.dts !== true || !config.clean || config.outDir || config.tsconfig) throw Error("Review tsup configuration");
const inputs = Array.isArray(entries)
  ? Object.fromEntries(entries.map(file => [file.slice(4, -3), file])) : entries;
if (!Object.values(inputs).every(file => /^src\/[a-zA-Z0-9_/-]+\.ts$/.test(file))) throw Error("Unexpected tsup entry");
const dir = resolve(process.env.SMITHERS_COMPILER_CACHE, "declarations");
const info = ts.getParsedCommandLineOfConfigFile(resolve("tsconfig.json"), {
  rootDir: resolve("src"), outDir: dir, noEmit: false, emitDeclarationOnly: true, declaration: true,
  declarationMap: false, sourceMap: false, incremental: true, tsBuildInfoFile: join(dir, "state.tsbuildinfo"),
  noEmitOnError: true,
}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw Error(d.messageText); } });
const roots = [...Object.values(inputs).map(file => resolve(file)), ...info.fileNames.filter(file => file.endsWith(".d.ts"))];

// Drop the whole cache if files move or any cached output was lost. TS
// checks the version of every source and imported declaration on edits.
function fingerprint() {
  const hash = new Bun.CryptoHasher("sha256");
  const files = [...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].sort();
  hash.update(JSON.stringify([ts.version, process.cwd(), info.fileNames, roots, info.options, files]));
  for (const file of files) hash.update(new Bun.CryptoHasher("sha256").update(readFileSync(join(dir, file))).digest());
  return hash.digest("hex");
}
const stamp = dir + ".sha256";
try {
  if (readFileSync(stamp, "utf8") !== fingerprint()) rmSync(dir, { recursive: true, force: true });
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  rmSync(dir, { recursive: true, force: true });
}
rmSync(stamp, { force: true });
const compiler = ts.createIncrementalProgram({ rootNames: roots, options: info.options });
const result = compiler.emit();
if (result.emitSkipped || info.errors.length) {
  const errors = [...info.errors, ...ts.getPreEmitDiagnostics(compiler.getProgram()), ...result.diagnostics];
  console.error(ts.formatDiagnostics(errors, {
    getCurrentDirectory: process.cwd, getCanonicalFileName: file => file, getNewLine: () => "\n",
  }));
  process.exit(1);
}
const entry = Object.fromEntries(Object.entries(inputs).map(([key, file]) => [key, join(dir, file.slice(4, -3) + ".d.ts")]));
await build({ ...config, config: false, entry: entries, dts: { entry } });
await Bun.write(stamp + "." + process.pid, fingerprint());
renameSync(stamp + "." + process.pid, stamp);
