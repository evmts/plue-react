/**
 * Seeded faults for the benchmark: small slips in the loop's own source, made
 * by rule and drawn by seed, so nobody picks the ones a gate is good at.
 */
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { join } from "node:path"
import type { Edit } from "./overlay.ts"
import { random } from "./scenario.ts"

/** The files a frame passes through: the controller, what it tells the model, its demands, and the agent around it. */
export const loopFiles = [
  "harness/src/CellTurn.ts", "harness/src/internal/frame.ts", "harness/src/internal/printChannel.ts", "harness/src/StructuredOutput.ts",
  "harness/src/Sufficiency.ts", "harness/src/CallLedger.ts", "harness/src/FailedCall.ts", "harness/src/internal/unobservedCall.ts",
  "harness/src/UnresolvedFailure.ts", "harness/src/NarrowedCheck.ts", "harness/src/TruncatedOutput.ts", "harness/src/VariablesPanel.ts",
  "harness/src/Cell.ts", "harness/src/CellValidation.ts", "harness/src/ContextWindow.ts", "harness/src/internal/elide.ts",
  "src/Agent.ts", "src/AgentAction.ts", "src/FlowEngineLike.ts"
]

export interface Fault {
  readonly id: string
  readonly rule: string
  readonly edit: Edit
  /** The faulty expression's place, for the build that only counts who gets there. */
  readonly span: { readonly file: string; readonly from: number; readonly to: number }
}

const flips: { readonly [operator: string]: string } = {
  "===": "!==", "!==": "===", "<": "<=", "<=": "<", ">": ">=", ">=": ">", "&&": "||", "||": "&&", "+": "-", "-": "+"
}

/** Every place in one file a rule applies to, in source order. An edit is only built for the ones drawn. */
const places = (ts: any, file: string, name: string): ReadonlyArray<{ readonly id: string; readonly make: () => Fault }> => {
  const text = readFileSync(file, "utf8")
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
  const found: Array<{ readonly id: string; readonly make: () => Fault }> = []
  const add = (rule: string, from: number, to: number, replacement: string): void => {
    const id = `${name}:${source.getLineAndCharacterOfPosition(from).line + 1}:${from}:${rule}`
    found.push({
      id,
      make: () => {
        // The edit carries its surroundings, so it names one place.
        let [start, end] = [from, to]
        while (text.indexOf(text.slice(start, end)) !== text.lastIndexOf(text.slice(start, end))) [start, end] = [Math.max(0, start - 40), Math.min(text.length, end + 40)]
        return { id, rule, span: { file, from, to }, edit: { file, find: text.slice(start, end), replace: text.slice(start, from) + replacement + text.slice(to, end) } }
      }
    })
  }
  const visit = (node: any): void => {
    if (ts.isTypeNode(node) || ts.isInterfaceDeclaration(node) || ts.isImportDeclaration(node) || ts.isTypeAliasDeclaration(node)) return
    if (ts.isBinaryExpression(node)) {
      const operator = node.operatorToken.getText()
      // Only a sum of numbers: `+` on text would not run.
      const isText = (operator === "+" || operator === "-") && !/^[\w.\s+*-]+$/.test(node.getText())
      if (flips[operator] !== undefined && !isText) {
        add(`${operator} to ${flips[operator]}`, node.getStart(), node.getEnd(), `((${node.left.getText()}) ${flips[operator]} (${node.right.getText()}))`)
      }
    } else if (ts.isConditionalExpression(node)) {
      add("swap branches", node.getStart(), node.getEnd(), `((${node.condition.getText()}) ? (${node.whenFalse.getText()}) : (${node.whenTrue.getText()}))`)
    } else if (ts.isIfStatement(node)) {
      add("skip if", node.expression.getStart(), node.expression.getEnd(), `false && (${node.expression.getText()})`)
    } else if (ts.isPropertyAssignment(node) && (ts.isNumericLiteral(node.initializer) || node.initializer.kind === ts.SyntaxKind.TrueKeyword || node.initializer.kind === ts.SyntaxKind.FalseKeyword)) {
      const value = node.initializer.getText()
      add("change constant", node.initializer.getStart(), node.initializer.getEnd(), value === "true" ? "false" : value === "false" ? "true" : `${value} + 1`)
    } else if (ts.isSpreadElement(node) && ts.isArrayLiteralExpression(node.parent)) {
      add("drop items", node.expression.getStart(), node.expression.getEnd(), `[...(${node.expression.getText()})].slice(1)`)
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  return found
}

/** `count` faults drawn by seed from every rule in every file, each file weighing the same as its number of places. */
export const faults = (checkout: string, seed: number, count: number): ReadonlyArray<Fault> => {
  const base = join(checkout, "packages/smithers/agent")
  const ts = createRequire(join(base, "regression/package.json"))("typescript")
  const all = loopFiles.flatMap((name) => places(ts, join(base, name), name))
  const { int } = random(seed)
  const drawn = new Map<string, Fault>()
  while (drawn.size < Math.min(count, all.length)) {
    const { id, make } = all[int(all.length)]!
    if (!drawn.has(id)) drawn.set(id, make())
  }
  return [...drawn.values()]
}

/** The unchanged loop, reporting which of these places a run evaluates: a run that never gets there cannot show the fault. */
export const counted = (drawn: ReadonlyArray<Fault>): ReadonlyArray<Edit> => {
  const files = [...new Set(drawn.map((fault) => fault.span.file))]
  return files.map((file) => {
    const inserts = drawn.flatMap(({ span }, index) => span.file === file ? [{ at: span.from, text: `(globalThis.__hits?.add(${index}), `, size: span.to - span.from, opens: true }, { at: span.to, text: ")", size: span.to - span.from, opens: false }] : [])
      // At one place, close before opening; the wider expression opens first and closes last.
      .sort((left, right) => left.at - right.at || Number(left.opens) - Number(right.opens) || (left.opens ? right.size - left.size : left.size - right.size))
    const text = readFileSync(file, "utf8")
    let contents = ""
    let from = 0
    for (const { at, text: added } of inserts) {
      contents += text.slice(from, at) + added
      from = at
    }
    return { file, contents: contents + text.slice(from) }
  })
}

if (import.meta.main) {
  const [checkout, seed, count] = process.argv.slice(2)
  for (const { edit, id } of faults(checkout!, Number(seed), Number(count))) process.stdout.write(`${id}\n    ${"replace" in edit ? edit.replace.replace(/\s+/g, " ").slice(0, 150) : ""}\n`)
}
