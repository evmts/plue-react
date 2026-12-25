// Deterministic edits to TypeScript functions: refactors that keep behaviour, and faults that usually do not.
import { parseSync } from "vite"

export function random(seed) {
  let s = seed >>> 0
  return () => { s = (s + 0x6d2b79f5) >>> 0; let t = Math.imul(s ^ (s >>> 15), 1 | s); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296 }
}
export function functionsOf(path, text) {
  const { program, errors } = parseSync(path, text)
  if (errors.length) throw new SyntaxError(errors[0].message)
  const out = new Map()
  for (const s of program.body) {
    const d = s.type === "ExportNamedDeclaration" ? s.declaration : s
    if (d?.type === "FunctionDeclaration") out.set(d.id.name, d)
    else if (d?.type === "VariableDeclaration" && d.kind === "const") {
      for (const v of d.declarations) if (/^(Arrow)?Function/.test(v.init?.type) && v.id.type === "Identifier") out.set(v.id.name, v.init)
    }
  }
  return out
}
const simple = (n) => n.type === "Identifier" || n.type === "Literal" || (n.type === "MemberExpression" && !n.computed && simple(n.object))
const flip = { "<": ">", ">": "<", "<=": ">=", ">=": "<=", "===": "===", "!==": "!==" }
const swap = { "<": "<=", "<=": "<", ">": ">=", ">=": ">", "===": "!==", "!==": "===", "+": "-", "-": "+", "*": "+", "/": "*", "&&": "||", "||": "&&", "??": "&&" }

function visit(node, see, parent) {
  if (/^TS/.test(node.type) && !/^TS(As|Satisfies|NonNull)/.test(node.type)) return
  see(node, parent)
  for (const k in node) {
    if (k === "typeAnnotation" || k === "returnType" || k === "typeParameters") continue
    const v = node[k]
    if (Array.isArray(v)) { for (const c of v) if (c?.type) visit(c, see, node) } else if (v?.type) visit(v, see, node)
  }
}
/** Every place one of these rules applies inside a function, as [start, end, replacement]. */
export function sites(text, fn, kind) {
  const t = (n) => text.slice(n.start, n.end)
  const out = []
  const add = (n, replacement, rule) => out.push({ start: n.start, end: n.end, replacement, rule })
  visit(fn, (n, parent) => {
    if (kind === "refactor") {
      if (n.type === "ConditionalExpression") add(n, `(!(${t(n.test)}) ? (${t(n.alternate)}) : (${t(n.consequent)}))`, "invert conditional")
      if (n.type === "BinaryExpression" && flip[n.operator] && simple(n.left) && simple(n.right)) add(n, `(${t(n.right)} ${flip[n.operator]} ${t(n.left)})`, "mirror comparison")
      if (n.type === "ReturnStatement" && n.argument) add(n, `{ const outcome = (${t(n.argument)}); return outcome }`, "name the result")
      if (n.type === "IfStatement" && n.alternate) add(n, `if (!(${t(n.test)})) { ${t(n.alternate)} } else { ${t(n.consequent)} }`, "invert if")
      if (n.type === "IfStatement" && n.test.type === "LogicalExpression" && n.test.operator !== "??") {
        add(n.test, `!(!(${t(n.test.left)}) ${n.test.operator === "&&" ? "||" : "&&"} !(${t(n.test.right)}))`, "De Morgan")
      }
      return
    }
    if ((n.type === "BinaryExpression" || n.type === "LogicalExpression") && swap[n.operator]) add(n, `(${t(n.left)} ${swap[n.operator]} ${t(n.right)})`, n.operator + " to " + swap[n.operator])
    if (n.type === "Literal" && typeof n.value === "number") add(n, `${n.value + 1}`, "number + 1")
    if (n.type === "Literal" && typeof n.value === "string" && n.value && parent?.type !== "Property" ) add(n, '""', "empty string")
    if (n.type === "Literal" && typeof n.value === "boolean") add(n, String(!n.value), "flip boolean")
    if (n.type === "IfStatement") add(n.test, `!(${t(n.test)})`, "negate if")
    if (n.type === "ReturnStatement" && n.argument) add(n.argument, "undefined as never", "return undefined")
    if (n.type === "ExpressionStatement" && n.expression.type === "CallExpression") add(n, ";", "drop call")
  })
  return out
}
/** Non-overlapping subset, applied from the end of the text. */
export function apply(text, chosen) {
  let out = text
  let limit = Infinity
  const used = []
  for (const e of [...chosen].sort((a, b) => b.start - a.start)) {
    if (e.end > limit) continue
    out = out.slice(0, e.start) + e.replacement + out.slice(e.end)
    limit = e.start
    used.push(e.rule)
  }
  return { text: out, rules: used }
}
