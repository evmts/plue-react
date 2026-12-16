const { createRequire } = require("node:module");
const { relative, resolve } = require("node:path");
const ts = createRequire(resolve("package.json"))("typescript");
const host = { ...ts.sys, onUnRecoverableConfigFileDiagnostic: d => { throw Error(d.messageText); } };
const config = ts.getParsedCommandLineOfConfigFile(resolve("tsconfig.json"), { rootDir: resolve("src"), sourceMap: false }, host);
const { options, fileNames, errors } = config;
if (options.outDir !== resolve("dist") || !options.declaration || options.noEmit) throw Error("Expected declaration emit into dist");
const program = ts.createProgram(fileNames, options);
const emitted = program.emit(undefined, (output, text) => {
  const file = relative(options.outDir, output);
  if (file.startsWith("..")) throw Error("Unexpected TypeScript output " + output);
  ts.sys.writeFile(/\.d\.ts(\.map)?$/.test(file) ? output : resolve(process.env.SMITHERS_EMIT, file), text);
});
const diagnostics = [...errors, ...ts.getPreEmitDiagnostics(program), ...emitted.diagnostics];
if (diagnostics.length) console.error(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
  getCurrentDirectory: process.cwd, getCanonicalFileName: x => x, getNewLine: () => "\n",
}));
if (emitted.emitSkipped || diagnostics.some(d => d.category === ts.DiagnosticCategory.Error)) process.exit(1);
