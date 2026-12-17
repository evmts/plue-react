// All current tsup packages use explicit production entries. A Bun test
// module cannot contribute to that graph unless a production file refers to
// it. Keep global declarations, unrecognized tests and ambiguous graphs in
// the build key. Tests themselves always run through their package scripts.
const parser = new Bun.Transpiler({ loader: "ts" });
export function testModule(code) {
  if (/\bdeclare\s+(?:global|module)\b|<reference\s/.test(code)) return false;
  try {
    return parser.scanImports(code).some(edge => edge.path === "bun:test" && edge.kind === "import-statement");
  } catch {
    return false;
  }
}

export function canReachTests(code) {
  return /test-fixtures|(?:from|import|require)\s*(?:\(\s*)?["'][^"']+\.test(?:\.[cm]?[jt]sx?)?["'`]|\b(?:import|require)\s*\((?!\s*["')])|import\.meta\.glob/.test(code);
}
