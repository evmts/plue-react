// Seeded edits of real source files.
//   faults      one small change of meaning, the kind a test should catch
//   harmless    an edit that keeps behaviour: comment, type, refactor, addition
import { createRequire } from "node:module"
import { globSync, readFileSync } from "node:fs"
import { join } from "node:path"

export function random(seed) {
  let a = seed >>> 0
  return () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 }
}
const sample = (list, n, next) => { const pool = [...list]; const out = []; while (out.length < n && pool.length) out.push(pool.splice(Math.floor(next() * pool.length), 1)[0]); return out }

export function mutants({ root, from, sources, faults = 60, harmless = 40, seed = 4394 }) {
  const ts = createRequire(join(root, from, "package.json"))("typescript")
  const K = ts.SyntaxKind
  const next = random(seed)
  const all = []
  const calm = { comment: [], type: [], refactor: [], addition: [] }
  const swaps = new Map([[K.LessThanToken, "<="], [K.LessThanEqualsToken, "<"], [K.GreaterThanToken, ">="], [K.GreaterThanEqualsToken, ">"], [K.EqualsEqualsEqualsToken, "!=="],
    [K.ExclamationEqualsEqualsToken, "==="], [K.AmpersandAmpersandToken, "||"], [K.BarBarToken, "&&"], [K.MinusToken, "+"], [K.AsteriskToken, "/"]])
  for (const path of globSync(sources, { cwd: root }).sort()) {
    const text = readFileSync(join(root, path), "utf8")
    const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true)
    const at = pos => file.getLineAndCharacterOfPosition(pos).line + 1
    const put = (list, kind, start, end, insert) => list.push({ path, kind, line: at(start), start, end, insert })
    const visit = n => {
      if (ts.isTypeNode(n) || ts.isImportDeclaration(n) || ts.isInterfaceDeclaration(n) || ts.isTypeAliasDeclaration(n) || ts.isExportDeclaration(n)) return
      if (ts.isBinaryExpression(n) && swaps.has(n.operatorToken.kind)) put(all, "operator", n.operatorToken.getStart(file), n.operatorToken.end, swaps.get(n.operatorToken.kind))
      if (n.kind === K.TrueKeyword || n.kind === K.FalseKeyword) put(all, "boolean", n.getStart(file), n.end, n.kind === K.TrueKeyword ? "false" : "true")
      if (ts.isNumericLiteral(n) && Number.isSafeInteger(Number(n.text))) put(all, "number", n.getStart(file), n.end, String(Number(n.text) + 1))
      if (ts.isStringLiteral(n) && !ts.isPropertyAssignment(n.parent) && !(n.parent.name === n)) put(all, "string", n.getStart(file), n.end, JSON.stringify(n.text + "~"))
      if (ts.isPrefixUnaryExpression(n) && n.operator === K.ExclamationToken) put(all, "negation", n.getStart(file), n.end, n.operand.getText(file))
      if (ts.isConditionalExpression(n)) put(all, "branch", n.whenTrue.getStart(file), n.whenFalse.end, n.whenFalse.getText(file) + " : " + n.whenTrue.getText(file))
      if (ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && ts.isBlock(n.parent)) put(all, "removed call", n.getStart(file), n.end, ";")
      if (ts.isReturnStatement(n) && n.expression && ts.isBlock(n.parent)) put(calm.refactor, "refactor", n.getStart(file), n.end, "const result$ = " + n.expression.getText(file) + "; return result$")
      if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && !n.type && n.initializer && ts.isBlock(n.parent.parent.parent)) put(calm.type, "type", n.initializer.end, n.initializer.end, " as any")
      ts.forEachChild(n, visit)
    }
    visit(file)
    for (const s of file.statements) {
      if (!ts.isFunctionDeclaration(s) && !ts.isVariableStatement(s)) continue
      put(calm.comment, "comment", s.getStart(file), s.getStart(file), "/* note */ ")
      put(calm.addition, "addition", s.getFullStart(), s.getFullStart(), "\nexport const added$ = (n: number): number => n + 1\n")
    }
  }
  const valid = m => {
    const text = readFileSync(join(root, m.path), "utf8")
    return !ts.createSourceFile(m.path, text.slice(0, m.start) + m.insert + text.slice(m.end), ts.ScriptTarget.Latest).parseDiagnostics.length
  }
  const each = Math.floor(harmless / 4)
  return { candidates: all.length, faults: sample(all.filter(valid), faults, next), harmless: Object.values(calm).flatMap(l => sample(l.filter(valid), each, next)) }
}
export const apply = (text, m) => text.slice(0, m.start) + m.insert + text.slice(m.end)
