/**
 * The cheap way to look ahead: read the program instead of running it.
 *
 * Finds the `ctx.call`s whose flow and input are written out as literals, in
 * source order, at the top level of the cell. It needs no second realm and
 * understands nothing: a path held in a variable or taken from an earlier
 * answer is invisible to it. Kept as an option so the benchmark can say what
 * running the program adds.
 */
import { parse } from "@babel/parser"
import * as Syntax from "@babel/types"

/** One call the text spells out. */
export interface Written {
  readonly flow: string
  /** The input as JSON text, or `undefined` when it is not a literal. */
  readonly json: string | undefined
  readonly at: boolean
}

const unwritten = Symbol("not a literal")

const literal = (node: Syntax.Node | null | undefined): unknown => {
  if (Syntax.isStringLiteral(node) || Syntax.isNumericLiteral(node) || Syntax.isBooleanLiteral(node)) return node.value
  if (Syntax.isNullLiteral(node)) return null
  if (Syntax.isTemplateLiteral(node) && node.expressions.length === 0) return node.quasis[0]!.value.cooked
  if (Syntax.isUnaryExpression(node, { operator: "-" }) && Syntax.isNumericLiteral(node.argument)) {
    return -node.argument.value
  }
  if (Syntax.isArrayExpression(node)) {
    const items = node.elements.map(literal)
    return items.includes(unwritten) ? unwritten : items
  }
  if (Syntax.isObjectExpression(node)) {
    const fields: Array<readonly [string, unknown]> = []
    for (const field of node.properties) {
      if (!Syntax.isObjectProperty(field) || field.computed) return unwritten
      const name = Syntax.isIdentifier(field.key) ? field.key.name : literal(field.key)
      const value = literal(field.value)
      if (typeof name !== "string" || value === unwritten) return unwritten
      fields.push([name, value])
    }
    return Object.fromEntries(fields)
  }
  return unwritten
}

/**
 * Lists the calls a program spells out, up to the first place where source
 * order stops being the order they run in and a call there might write.
 */
export const calls = (program: string, writes: (flow: string) => boolean): ReadonlyArray<Written> => {
  const found: Array<Written> = []
  const source = parse(program, {
    sourceType: "script",
    allowAwaitOutsideFunction: true,
    errorRecovery: true
  })
  for (const statement of source.program.body) {
    const straight = Syntax.isVariableDeclaration(statement) || Syntax.isExpressionStatement(statement)
    let lost = false
    Syntax.traverseFast(statement, (node) => {
      if (
        !Syntax.isCallExpression(node) || !Syntax.isMemberExpression(node.callee) ||
        !Syntax.isIdentifier(node.callee.object, { name: "ctx" }) ||
        !Syntax.isIdentifier(node.callee.property, { name: "call" })
      ) return
      const [first, second, third] = node.arguments
      const flow = literal(first)
      if (typeof flow !== "string") {
        lost = true
        return
      }
      if (!straight) {
        if (writes(flow)) lost = true
        return
      }
      const input = second === undefined ? null : literal(second)
      found.push({ flow, json: input === unwritten ? undefined : JSON.stringify(input), at: third !== undefined })
    })
    if (lost) break
  }
  return found
}
