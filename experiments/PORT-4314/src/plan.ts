/** Input plans: JSON values describing arguments, derived from parameter types, so base and head get fresh equal copies. */
import ts from "typescript"
import type { Entry } from "./project.ts"

export type Plan =
  | { readonly k: "v"; readonly v: string | number | boolean | null }
  | { readonly k: "u" }
  | { readonly k: "x" }
  | { readonly k: "a"; readonly i: ReadonlyArray<Plan> }
  | { readonly k: "o"; readonly p: Readonly<Record<string, Plan>> }
  | { readonly k: "f"; readonly n: string; readonly a: boolean; readonly r: ReadonlyArray<Plan> }
  | { readonly k: "m"; readonly e: ReadonlyArray<readonly [Plan, Plan]> }
  | { readonly k: "s"; readonly i: ReadonlyArray<Plan> }
  | { readonly k: "d"; readonly v: number }

export type Rng = () => number

/** mulberry32: small, seedable, and the same on every host. */
export const rng = (seed: number): Rng => {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
export const pick = <A>(random: Rng, items: ReadonlyArray<A>): A => items[Math.floor(random() * items.length)]

export class Unsupported extends Error {}

export interface Pools {
  readonly numbers: ReadonlyArray<number>
  readonly strings: ReadonlyArray<string>
}

/** Boundary bugs live next to the literals a file mentions, so those literals join the generic pools. */
export const poolsOf = (source: ts.SourceFile): Pools => {
  const numbers = new Set([0, 1, 2, 3, 4, 5, 7, 10, -1, 0.5, 100])
  const strings = new Set(["", "a", "b", "ab", " x ", "Zed", "a/b", "1"])
  const visit = (node: ts.Node): void => {
    if (ts.isNumericLiteral(node)) {
      const value = Number(node.text)
      if (Number.isFinite(value) && Math.abs(value) < 1e6) for (const near of [value - 1, value, value + 1]) numbers.add(near)
    } else if (ts.isStringLiteral(node) && node.text.length < 24 && !ts.isImportDeclaration(node.parent)) strings.add(node.text)
    ts.forEachChild(node, visit)
  }
  visit(source)
  return { numbers: [...numbers], strings: [...strings] }
}

export const planArguments = (checker: ts.TypeChecker, entry: Entry, pools: Pools, random: Rng): Plan[] => {
  const F = ts.TypeFlags
  const of = (type: ts.Type, name: string, depth: number): Plan => {
    const flags = type.flags
    if (flags & (F.Any | F.Never)) throw new Unsupported(`${name}: ${checker.typeToString(type)}`)
    if (flags & (F.Undefined | F.Void)) return { k: "u" }
    if (flags & F.Null) return { k: "v", v: null }
    if (type.isStringLiteral() || type.isNumberLiteral()) return { k: "v", v: type.value }
    if (flags & F.BooleanLiteral) return { k: "v", v: checker.typeToString(type) === "true" }
    if (flags & F.Number) return { k: "v", v: random() < 0.6 ? Math.floor(random() * 6) : pick(random, pools.numbers) }
    if (flags & F.String) return { k: "v", v: pick(random, pools.strings) }
    if (flags & F.Boolean) return { k: "v", v: random() < 0.5 }
    if (flags & F.TemplateLiteral) throw new Unsupported(`${name}: template literal type`)
    if (flags & (F.TypeParameter | F.Unknown)) {
      const bound = checker.getBaseConstraintOfType(type)
      if (bound !== undefined && !(bound.flags & F.Unknown)) return of(bound, name, depth)
      return { k: "v", v: random() < 0.5 ? Math.floor(random() * 9) : pick(random, pools.strings) }
    }
    if (type.isUnion()) return of(pick(random, type.types), name, depth)
    if (type.isIntersection() && type.types.some((part) => part.flags & (F.String | F.Number))) {
      return of(type.types.find((part) => part.flags & (F.String | F.Number))!, name, depth)
    }
    if (depth > 5) throw new Unsupported(`${name}: type nests too deeply`)
    if (checker.isTupleType(type)) {
      return { k: "a", i: checker.getTypeArguments(type as ts.TypeReference).map((item, i) => of(item, `${name}${i}`, depth + 1)) }
    }
    if (checker.isArrayType(type)) {
      const item = checker.getTypeArguments(type as ts.TypeReference)[0]
      return { k: "a", i: Array.from({ length: Math.floor(random() * 6) }, () => of(item, name, depth + 1)) }
    }
    const symbol = type.getSymbol()?.name
    const args = checker.getTypeArguments(type as ts.TypeReference)
    if (symbol === "Date") return { k: "d", v: 1_700_000_000_000 + pick(random, [0, 1, 59_000, 3_600_000, -86_400_000, 2_592_000_000]) }
    if (symbol === "Set" || symbol === "ReadonlySet") {
      return { k: "s", i: Array.from({ length: Math.floor(random() * 4) }, () => of(args[0], name, depth + 1)) }
    }
    if (symbol === "Map" || symbol === "ReadonlyMap") {
      return {
        k: "m",
        e: Array.from({ length: Math.floor(random() * 4) }, () => [of(args[0], name, depth + 1), of(args[1], name, depth + 1)] as const)
      }
    }
    const call = type.getCallSignatures()[0]
    if (call !== undefined) {
      const result = checker.getReturnTypeOfSignature(call)
      const awaited = checker.getAwaitedType(result) ?? result
      const outcome = (): Plan => {
        if (random() < 0.12) return { k: "x" }
        try {
          return of(awaited, name, depth + 1)
        } catch (error) {
          if (error instanceof Unsupported) return { k: "u" }
          throw error
        }
      }
      return { k: "f", n: name, a: awaited !== result && !result.isUnion(), r: [outcome(), outcome()] }
    }
    const declared = symbol === undefined ? undefined : type.getSymbol()?.declarations?.[0]?.getSourceFile().fileName
    if (declared !== undefined && /\/lib\.[^/]*\.d\.ts$/.test(declared) && !["Record", "Pick", "Partial", "Omit", "__type"].includes(symbol!)) {
      throw new Unsupported(`${name}: ${symbol}`)
    }
    if (flags & F.Object || type.isIntersection()) {
      const p: Record<string, Plan> = {}
      for (const property of checker.getPropertiesOfType(type)) {
        if (property.flags & ts.SymbolFlags.Optional && random() < 0.4) continue
        p[property.name] = of(checker.getTypeOfSymbolAtLocation(property, entry.node), property.name, depth + 1)
      }
      const index = checker.getIndexTypeOfType(type, ts.IndexKind.String)
      if (index !== undefined) {
        for (const key of ["a", "b", ...pools.strings.slice(-3)]) if (key !== "" && random() < 0.5) p[key] ??= of(index, key, depth + 1)
      }
      return { k: "o", p }
    }
    throw new Unsupported(`${name}: ${checker.typeToString(type)}`)
  }
  const plans: Plan[] = []
  for (const parameter of entry.signature.getParameters()) {
    const declaration = parameter.valueDeclaration
    const type = checker.getTypeOfSymbolAtLocation(parameter, entry.node)
    if (declaration !== undefined && ts.isParameter(declaration)) {
      if (declaration.dotDotDotToken) {
        const rest = of(type, parameter.name, 0)
        if (rest.k === "a") plans.push(...rest.i)
        continue
      }
      if ((declaration.initializer || declaration.questionToken) && random() < 0.4) {
        plans.push({ k: "u" })
        continue
      }
    }
    plans.push(of(type, parameter.name, 0))
  }
  return plans
}

/** One-step simplifications, used to shrink a counterexample before a person reads it. */
export function* simpler(plan: Plan): Generator<Plan> {
  switch (plan.k) {
    case "v":
      if (typeof plan.v === "number" && plan.v !== 0) {
        yield { k: "v", v: 0 }
        if (plan.v !== 1) yield { k: "v", v: 1 }
        if (plan.v > 2) yield { k: "v", v: Math.floor(plan.v / 2) }
        if (plan.v > 2) yield { k: "v", v: plan.v - 1 }
      } else if (typeof plan.v === "string" && plan.v !== "" && plan.v !== "a") {
        yield { k: "v", v: "" }
        yield { k: "v", v: "a" }
      }
      return
    case "a":
    case "s":
      for (let i = 0; i < plan.i.length; i += 1) yield { k: plan.k, i: plan.i.filter((_, at) => at !== i) }
      for (let i = 0; i < plan.i.length; i += 1) {
        for (const next of simpler(plan.i[i])) yield { k: plan.k, i: plan.i.map((item, at) => (at === i ? next : item)) }
      }
      return
    case "o":
      for (const key of Object.keys(plan.p)) for (const next of simpler(plan.p[key])) yield { k: "o", p: { ...plan.p, [key]: next } }
      return
    case "f":
      if (plan.r.some((outcome) => outcome.k === "x")) yield { ...plan, r: plan.r.filter((outcome) => outcome.k !== "x") }
      return
    default:
  }
}

export const show = (plan: Plan): string => {
  switch (plan.k) {
    case "v": return JSON.stringify(plan.v)
    case "u": return "undefined"
    case "x": return "<throws>"
    case "a": return `[${plan.i.map(show).join(", ")}]`
    case "o": return `{${Object.entries(plan.p).map(([key, value]) => `${key}: ${show(value)}`).join(", ")}}`
    case "f": return `<${plan.a ? "async " : ""}fn → ${plan.r.map(show).join(" | ") || "undefined"}>`
    case "m": return `Map(${plan.e.map(([key, value]) => `${show(key)} → ${show(value)}`).join(", ")})`
    case "s": return `Set(${plan.i.map(show).join(", ")})`
    case "d": return `Date(${new Date(plan.v).toISOString()})`
  }
}
