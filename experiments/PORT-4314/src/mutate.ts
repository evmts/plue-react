/** Candidate edits: seeded defects, and look-alike edits that keep behaviour. Neither is trusted until it has been executed. */
import ts from "typescript"
import { type Files, importersOf, sourceOf } from "./project.ts"

/** The functional classes of `seeded-bugs/labels.ts`; its injection class is out of scope here. */
export const BUG_CLASSES = [
  "missing-await",
  "off-by-one-boundary",
  "resource-leak",
  "deleted-null-check",
  "tautological-test",
  "cross-file-signature-mismatch"
] as const
export type BugClass = (typeof BUG_CLASSES)[number]

interface Edit { readonly start: number; readonly end: number; readonly text: string }

export interface Candidate {
  readonly file: string
  /** `bug` or `clean` is the author's intent; the exam keeps a candidate only when execution agrees. */
  readonly intent: "bug" | "clean"
  readonly kind: BugClass | `clean:${string}`
  readonly note: string
  /** The changed file's head text. */
  readonly head: string
  /** One-based head line of the edit. */
  readonly line: number
  /** Start offset of the enclosing top-level statement in the base file. */
  readonly scope: number
}

const pure = (node: ts.Expression): boolean =>
  ts.isIdentifier(node) || ts.isNumericLiteral(node) || (ts.isPropertyAccessExpression(node) && pure(node.expression))

const insideTry = (node: ts.Node): boolean => {
  for (let at = node.parent; at !== undefined && !ts.isFunctionLike(at); at = at.parent) if (ts.isTryStatement(at)) return true
  return false
}

const RELEASE = /(?:^|\.)(?:close|clearInterval|clearTimeout|release|dispose|destroy|unsubscribe|unlock|disconnect|stop|delete)$/
const NULLISH = /(?:^|[(&|\s])!\s*[\w.]+(?![\w.(])|(?<!!)===?\s*(?:null|undefined)\b/

export const candidates = (program: ts.Program, files: Files, file: string): Candidate[] => {
  const source = sourceOf(program, file)
  const checker = program.getTypeChecker()
  const text = files[file]
  const out: Candidate[] = []

  const add = (node: ts.Node, intent: Candidate["intent"], kind: Candidate["kind"], note: string, edits: ReadonlyArray<Edit>): void => {
    const sorted = [...edits].sort((a, b) => a.start - b.start)
    let head = ""
    let at = 0
    for (const edit of sorted) {
      head += text.slice(at, edit.start) + edit.text
      at = edit.end
    }
    head += text.slice(at)
    let top: ts.Node = node
    while (top.parent !== undefined && !ts.isSourceFile(top.parent)) top = top.parent
    const line = head.slice(0, sorted[0].start).split("\n").length
    out.push({ file, intent, kind, note, head, line, scope: top.getStart(source) })
  }
  const replace = (node: ts.Node, next: string): Edit => ({ start: node.getStart(source), end: node.getEnd(), text: next })
  /** A whole statement, with its indentation and line break when it owns the line. */
  const remove = (node: ts.Node): Edit => {
    let start = node.getStart(source)
    let end = node.getEnd()
    while (start > 0 && /[ \t]/.test(text[start - 1])) start -= 1
    if (text[end] === "\n" && (start === 0 || text[start - 1] === "\n")) end += 1
    else start = node.getStart(source)
    return { start, end, text: "" }
  }
  const src = (node: ts.Node): string => node.getText(source)
  const numeric = (node: ts.Expression): boolean => (checker.getTypeAtLocation(node).flags & ts.TypeFlags.NumberLike) !== 0

  const visit = (node: ts.Node): void => {
    if (ts.isAwaitExpression(node)) {
      add(node, "bug", "missing-await", `dropped await on ${src(node.expression)}`, [replace(node, src(node.expression))])
      if (ts.isReturnStatement(node.parent) && !insideTry(node)) {
        add(node, "clean", "clean:return-await", "return await outside try", [replace(node, src(node.expression))])
      }
    }
    if (ts.isBinaryExpression(node)) {
      const { left, right } = node
      const operator = src(node.operatorToken)
      const widened: Record<string, string> = { "<": "<=", "<=": "<", ">": ">=", ">=": ">" }
      const mirrored: Record<string, string> = { "<": ">", "<=": ">=", ">": "<", ">=": "<=" }
      if (operator in widened) {
        add(node, "bug", "off-by-one-boundary", `${operator} became ${widened[operator]} in ${src(node)}`, [replace(node.operatorToken, widened[operator])])
        if (pure(left) && pure(right)) {
          add(node, "clean", "clean:mirrored-comparison", "operands swapped with the operator", [replace(node, `${src(right)} ${mirrored[operator]} ${src(left)}`)])
        }
      }
      if ((operator === "+" || operator === "-") && ts.isNumericLiteral(right) && right.text === "1" && numeric(left)) {
        add(node, "bug", "off-by-one-boundary", `lost ${operator} 1 in ${src(node)}`, [replace(node, src(left))])
      }
      if (operator === "??") {
        const bare = ts.isLeftHandSideExpression(left) ? src(left) : `(${src(left)})`
        add(node, "bug", "deleted-null-check", `lost fallback ${src(right)}`, [replace(node, `${bare}!`)])
        if (pure(left)) {
          add(node, "clean", "clean:spelled-out-fallback", "?? written as an explicit check", [
            replace(node, `(${src(left)} !== null && ${src(left)} !== undefined ? ${src(left)} : ${src(right)})`)
          ])
        }
      }
    }
    if (ts.isPropertyAccessExpression(node) && node.questionDotToken !== undefined) {
      add(node, "bug", "deleted-null-check", `lost ?. on ${src(node.expression)}`, [replace(node.questionDotToken, "!.")])
    }
    if (
      ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
      /^(slice|substring)$/.test(node.expression.name.text) && node.arguments.length === 2
    ) {
      add(node, "bug", "off-by-one-boundary", `${src(node)} ends one early`, [replace(node.arguments[1], `${src(node.arguments[1])} - 1`)])
    }
    if (ts.isIfStatement(node)) {
      const condition = src(node.expression)
      const branch = ts.isBlock(node.thenStatement) && node.thenStatement.statements.length === 1 ? node.thenStatement.statements[0] : node.thenStatement
      const leaves = ts.isReturnStatement(branch) || ts.isThrowStatement(branch) || ts.isContinueStatement(branch)
      if (leaves && node.elseStatement === undefined && !ts.isIfStatement(node.parent)) {
        if (NULLISH.test(condition)) add(node, "bug", "deleted-null-check", `removed guard if (${condition})`, [remove(node)])
      }
      if (node.elseStatement === undefined && condition.length <= 48 && !/[({]/.test(condition)) {
        const simple = /^!?\s*[\w.]+$/.test(condition)
        const self = simple ? condition : `(${condition})`
        const negated = condition.startsWith("!") && simple ? condition.slice(1).trim() : `!${self}`
        add(node, "bug", "tautological-test", `condition contradicts itself: ${condition}`, [replace(node.expression, `${self} && ${negated}`)])
      }
      if (node.elseStatement !== undefined && ts.isBlock(node.elseStatement) && ts.isBlock(node.thenStatement)) {
        add(node, "clean", "clean:inverted-branches", "if/else swapped with a negated condition", [
          replace(node, `if (!(${condition})) ${src(node.elseStatement)} else ${src(node.thenStatement)}`)
        ])
      }
    }
    if (ts.isExpressionStatement(node)) {
      const call = ts.isAwaitExpression(node.expression) ? node.expression.expression : node.expression
      if (ts.isCallExpression(call) && RELEASE.test(src(call.expression))) {
        add(node, "bug", "resource-leak", `removed ${src(call)}`, [remove(node)])
      }
    }
    if (ts.isArrowFunction(node) && ts.isCallExpression(node.body) && RELEASE.test(src(node.body.expression))) {
      add(node, "bug", "resource-leak", `cleanup no longer runs ${src(node.body)}`, [replace(node.body, "undefined")])
    }
    if (
      ts.isReturnStatement(node) && node.expression !== undefined && ts.isBlock(node.parent) && !/\bresult\b/.test(text) &&
      (ts.isBinaryExpression(node.expression) || ts.isCallExpression(node.expression))
    ) {
      const indent = /[ \t]*$/.exec(text.slice(0, node.getStart(source)))![0]
      add(node, "clean", "clean:named-result", "return value given a name", [
        replace(node, `const result = ${src(node.expression)}${text.includes(";\n") ? ";" : ""}\n${indent}return result${text.includes(";\n") ? ";" : ""}`)
      ])
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && !ts.isSourceFile(node.parent.parent.parent)) {
      const symbol = checker.getSymbolAtLocation(node.name)
      const next = `${node.name.text}Value`
      if (symbol !== undefined && !text.includes(next)) {
        const uses: ts.Identifier[] = []
        let shorthand = false
        const collect = (at: ts.Node): void => {
          if (ts.isShorthandPropertyAssignment(at) && checker.getShorthandAssignmentValueSymbol(at) === symbol) shorthand = true
          if (ts.isIdentifier(at) && checker.getSymbolAtLocation(at) === symbol) uses.push(at)
          ts.forEachChild(at, collect)
        }
        collect(source)
        if (!shorthand) add(node, "clean", "clean:renamed-local", `${node.name.text} renamed`, uses.map((use) => replace(use, next)))
      }
    }
    if (ts.isFunctionDeclaration(node) && node.name !== undefined && node.modifiers?.some((item) => item.kind === ts.SyntaxKind.ExportKeyword)) {
      const callers = importersOf(files, file).filter((importer) => new RegExp(`\\b${node.name!.text}\\s*\\(`).test(files[importer]))
      const plain = (item: ts.ParameterDeclaration) => ts.isIdentifier(item.name) && !item.initializer && !item.questionToken && !item.dotDotDotToken
      for (let i = 0; callers.length > 0 && i + 1 < node.parameters.length; i += 1) {
        const [a, b] = [node.parameters[i], node.parameters[i + 1]]
        if (!plain(a) || !plain(b) || a.type === undefined || b.type === undefined || src(a.type) !== src(b.type)) continue
        add(a, "bug", "cross-file-signature-mismatch", `${node.name.text} swapped ${src(a.name)} and ${src(b.name)}; callers did not`, [
          replace(a, src(b)),
          replace(b, src(a))
        ])
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return out
}

/** Files whose exported functions can show a candidate's effect. A stale caller shows only through the callers. */
export const observers = (files: Files, candidate: Pick<Candidate, "file" | "kind">): string[] => {
  const callers = importersOf(files, candidate.file)
  return candidate.kind === "cross-file-signature-mismatch" ? callers : [candidate.file, ...callers]
}
