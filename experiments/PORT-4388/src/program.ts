/**
 * The live list: a plugin view written as data, and its check.
 *
 * A program sits in the manifest's `render: { "kind": "blocks", "blocks": [program] }`,
 * which today's `Manifest.decode` admits as opaque JSON. It is one more kind of
 * the block a repository's home is already made of (`@smthrs/views` `Home`),
 * told apart by its `type` in the same way. It has no loops, no recursion and
 * no expressions, only field names, text templates and closed formats, so every
 * admitted program costs a bounded amount per row.
 *
 * `check` reads the row schema the host already publishes for the query and
 * reports every problem at once, each with its path.
 */

/** A row of a host query. Rows are immutable: a changed row is a new object. */
export type Row = Readonly<Record<string, unknown>>

/** A value a program compares with. */
export type Scalar = string | number | boolean | null

/** The part of the package's `JsonSchema.Resolved` a row schema uses. */
export interface RowSchema {
  readonly type?: string | ReadonlyArray<string>
  readonly properties?: { readonly [name: string]: RowSchema }
  readonly required?: ReadonlyArray<string>
  readonly enum?: ReadonlyArray<unknown>
}

/** A test on one field: its value is listed, or is not. */
export type Clause =
  | { readonly field: string; readonly in: ReadonlyArray<Scalar> }
  | { readonly field: string; readonly not: ReadonlyArray<Scalar> }

/** One order term. `first` puts the listed values first, in order, and ties the rest. Null always sorts last. */
export interface Sort {
  readonly by: string
  readonly dir?: "asc" | "desc"
  readonly first?: ReadonlyArray<Scalar>
}

/** A tone the host's theme colors. */
export type Tone = "ok" | "warn" | "bad" | "run" | "muted"

/** How a stored value reads: its word, and its tone. */
export interface Word {
  readonly word: string
  readonly tone?: Tone
}

/** A field with the name a person reads. */
export interface Named {
  readonly field: string
  readonly label: string
}

/** A number above the list: the rows a condition holds for, or the sum of an integer field over them. */
export interface Count {
  readonly label: string
  readonly where?: ReadonlyArray<Clause>
  readonly sum?: string
}

/** A column: text from the first template whose fields all have values, or the time between two instants. */
export interface Column {
  readonly label: string
  readonly text?: string | ReadonlyArray<string>
  readonly span?: { readonly from: ReadonlyArray<string>; readonly to?: string }
  /** The `words` field whose tone colors the cell. */
  readonly tone?: string
  readonly align?: "start" | "end"
  /** The field a press on the heading sorts by. */
  readonly sort?: string
}

/** A live list over one query. */
export interface Program {
  readonly type: "list"
  /** The query, one of the view's `reads`. */
  readonly query: string
  /** The list's accessible name. */
  readonly label: string
  /** The field that identifies a row. */
  readonly key: string
  /** What the list says with no rows. */
  readonly empty: string
  /** Fields that hold ISO instants. */
  readonly times?: ReadonlyArray<string>
  readonly words?: { readonly [field: string]: { readonly [value: string]: Word } }
  readonly where?: ReadonlyArray<Clause>
  readonly search?: ReadonlyArray<string>
  readonly filters?: ReadonlyArray<Named>
  readonly groups?: ReadonlyArray<Named>
  /** The group field the list opens with. */
  readonly grouped?: string
  readonly sort?: ReadonlyArray<Sort>
  readonly counts?: ReadonlyArray<Count>
  readonly columns: ReadonlyArray<Column>
}

/** One thing wrong with a program, and where. */
export interface Problem {
  readonly path: string
  readonly detail: string
}

/** The bounds on a program. With them, one row costs at most a few hundred field reads. */
export const limits = Object.freeze({
  columns: 16,
  templates: 6,
  templateLength: 200,
  clauses: 8,
  values: 64,
  sorts: 4,
  counts: 8,
  filters: 6,
  groups: 6,
  search: 8,
  label: 80
})

/** What a template is made of: fixed text, or a field in a format. */
export type Part = string | { readonly field: string; readonly format: Format }

/** The closed formats. */
export type Format = "plain" | "word" | "number" | "tokens" | "usd" | "ago"

const formats: ReadonlySet<string> = new Set(["word", "number", "tokens", "usd", "ago"])
const tones: ReadonlySet<unknown> = new Set(["ok", "warn", "bad", "run", "muted"])
const fieldName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const placeholder = /\{([^{}]*)\}/g

/** Splits a template into its parts, or says what is wrong with it. */
export const parseTemplate = (text: string): ReadonlyArray<Part> | string => {
  const parts: Array<Part> = []
  let from = 0
  for (const match of text.matchAll(placeholder)) {
    const before = text.slice(from, match.index)
    if (/[{}]/.test(before)) return "a brace is not closed"
    if (before !== "") parts.push(before)
    const [field, format, ...rest] = match[1]!.split("|")
    if (!fieldName.test(field!) || rest.length > 0) return "a placeholder is {field} or {field|format}"
    if (format !== undefined && !formats.has(format)) return `a format is one of ${[...formats].join(", ")}`
    parts.push({ field: field!, format: (format ?? "plain") as Format })
    from = match.index + match[0].length
  }
  const rest = text.slice(from)
  if (/[{}]/.test(rest)) return "a brace is not closed"
  if (rest !== "") parts.push(rest)
  return parts
}

/** Whether two names are one edit apart, a swap of neighbours included. */
const near = (left: string, right: string): boolean => {
  const [a, b] = left.length <= right.length ? [left, right] : [right, left]
  if (b.length - a.length > 1) return false
  let at = 0
  while (at < a.length && a[at] === b[at]) at += 1
  if (a.length !== b.length) return a.slice(at) === b.slice(at + 1)
  return (
    a.slice(at + 1) === b.slice(at + 1) ||
    (a[at] === b[at + 1] && a[at + 1] === b[at] && a.slice(at + 2) === b.slice(at + 2))
  )
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const typesOf = (schema: RowSchema): ReadonlyArray<string> =>
  schema.type === undefined ? [] : typeof schema.type === "string" ? [schema.type] : schema.type

/**
 * Checks a program against its query's row schema. An empty answer means it
 * draws; otherwise every problem is listed, in the order it was written.
 */
export const check = (
  input: unknown,
  reads: ReadonlyArray<string>,
  schemaOf: (query: string) => RowSchema | undefined
): ReadonlyArray<Problem> => {
  const problems: Array<Problem> = []
  const no = (path: string, detail: string): void => void problems.push({ path, detail })

  const only = (value: Readonly<Record<string, unknown>>, path: string, known: ReadonlyArray<string>): void => {
    for (const [index, key] of Object.keys(value).entries()) {
      if (known.includes(key)) continue
      const close = known.find((name) => near(name, key))
      const at = fieldName.test(key) ? `${path}${path === "" ? "" : "."}${key}` : `${path}[key:${index}]`
      no(at, close === undefined ? "unknown field" : `unknown field; did you mean ${close}?`)
    }
  }
  const text = (value: unknown, path: string, max: number = limits.label): value is string => {
    if (typeof value === "string" && value.trim() !== "" && value.length <= max) return true
    no(path, `is text of 1 to ${max} characters`)
    return false
  }
  const list = (value: unknown, path: string, max: number, min = 0): ReadonlyArray<unknown> => {
    if (value === undefined && min === 0) return []
    if (Array.isArray(value) && value.length >= min && value.length <= max) return value
    no(path, `is a list of ${min} to ${max} entries`)
    return []
  }
  const record = (value: unknown, path: string): value is Readonly<Record<string, unknown>> => {
    if (isRecord(value)) return true
    no(path, "is an object")
    return false
  }

  if (!record(input, "")) return problems
  only(input, "", [
    "type",
    "query",
    "label",
    "key",
    "empty",
    "times",
    "words",
    "where",
    "search",
    "filters",
    "groups",
    "grouped",
    "sort",
    "counts",
    "columns"
  ])
  text(input["label"], "label")
  text(input["empty"], "empty")
  if (input["type"] !== "list") no("type", "is list")
  const query = input["query"]
  const schema = typeof query === "string" && reads.includes(query) ? schemaOf(query) : undefined
  if (schema === undefined) {
    // Without a schema every field would be a second, misleading problem.
    no("query", "names a query in the view's reads")
    return problems
  }
  const properties = schema.properties ?? {}
  const names = Object.keys(properties)

  /** A field the schema declares and a cell can show. */
  const field = (value: unknown, path: string): value is string => {
    if (typeof value !== "string" || !fieldName.test(value)) {
      no(path, "is a field name")
      return false
    }
    if (!Object.hasOwn(properties, value)) {
      const close = names.find((name) => near(name, value))
      no(path, `the rows have no ${value}${close === undefined ? "" : `; did you mean ${close}?`}`)
      return false
    }
    if (typesOf(properties[value]!).some((type) => type === "object" || type === "array")) {
      no(path, `${value} is not a single value`)
      return false
    }
    return true
  }
  const numeric = (name: string): boolean =>
    typesOf(properties[name]!).every((type) => type === "integer" || type === "number" || type === "null")
  const integer = (name: string): boolean =>
    typesOf(properties[name]!).every((type) => type === "integer" || type === "null")
  /** Values a field can hold: a listed value outside the schema's enum never matches, so it is a typo. */
  const values = (value: unknown, path: string, name: string): void => {
    const allowed = properties[name]!.enum
    for (const [index, entry] of list(value, path, limits.values, 1).entries()) {
      if (entry !== null && !["string", "number", "boolean"].includes(typeof entry)) {
        no(`${path}[${index}]`, "is a single value")
      } else if (entry !== null && allowed !== undefined && !allowed.includes(entry)) {
        const close = allowed.find(
          (known) => typeof known === "string" && typeof entry === "string" && near(known, entry)
        )
        no(`${path}[${index}]`, `${name} is never this value${close === undefined ? "" : `; did you mean ${close}?`}`)
      }
    }
  }
  const clauses = (value: unknown, path: string): void => {
    for (const [index, clause] of list(value, path, limits.clauses).entries()) {
      const at = `${path}[${index}]`
      if (!record(clause, at)) continue
      only(clause, at, ["field", "in", "not"])
      if ("in" in clause === "not" in clause) no(at, "has either in or not")
      if (!field(clause["field"], `${at}.field`)) continue
      const word = "in" in clause ? "in" : "not"
      if (word in clause) values(clause[word], `${at}.${word}`, clause["field"])
    }
  }
  const named = (value: unknown, path: string, max: number): void => {
    const seen = new Set<string>()
    for (const [index, entry] of list(value, path, max).entries()) {
      const at = `${path}[${index}]`
      if (!record(entry, at)) continue
      only(entry, at, ["field", "label"])
      text(entry["label"], `${at}.label`)
      if (!field(entry["field"], `${at}.field`)) continue
      if (seen.has(entry["field"])) no(`${at}.field`, `${entry["field"]} is listed twice`)
      seen.add(entry["field"])
    }
  }

  if (field(input["key"], "key")) {
    const name = input["key"]
    if (typesOf(properties[name]!).join() !== "string" || !(schema.required ?? []).includes(name)) {
      no("key", "is a required string field")
    }
  }
  const times = new Set<string>()
  for (const [index, name] of list(input["times"], "times", 32).entries()) {
    if (!field(name, `times[${index}]`)) continue
    if (typesOf(properties[name]!).every((type) => type === "string" || type === "null")) times.add(name)
    else no(`times[${index}]`, `${name} is not text`)
  }
  const words = new Set<string>()
  if (input["words"] !== undefined && record(input["words"], "words")) {
    for (const [name, map] of Object.entries(input["words"])) {
      if (!field(name, "words") || !record(map, `words.${name}`)) continue
      words.add(name)
      const allowed = properties[name]!.enum
      if (Object.keys(map).length > limits.values) no(`words.${name}`, `has at most ${limits.values} words`)
      for (const [index, [value, word]] of Object.entries(map).entries()) {
        const at = fieldName.test(value) ? `words.${name}.${value}` : `words.${name}[key:${index}]`
        if (allowed !== undefined && !allowed.some((known) => String(known) === value)) {
          const close = allowed.find((known) => near(String(known), value))
          no(at, `${name} is never this value${close === undefined ? "" : `; did you mean ${close}?`}`)
        }
        if (!record(word, at)) continue
        only(word, at, ["word", "tone"])
        text(word["word"], `${at}.word`)
        if (word["tone"] !== undefined && !tones.has(word["tone"])) {
          no(`${at}.tone`, `is one of ${[...tones].join(", ")}`)
        }
      }
    }
  }
  clauses(input["where"], "where")
  for (const [index, name] of list(input["search"], "search", limits.search).entries()) field(name, `search[${index}]`)
  named(input["filters"], "filters", limits.filters)
  named(input["groups"], "groups", limits.groups)
  if (input["grouped"] !== undefined) {
    const groups = Array.isArray(input["groups"]) ? input["groups"] : []
    if (!groups.some((group) => isRecord(group) && group["field"] === input["grouped"])) {
      no("grouped", "is the field of one of the groups")
    }
  }
  for (const [index, sort] of list(input["sort"], "sort", limits.sorts).entries()) {
    const at = `sort[${index}]`
    if (!record(sort, at)) continue
    only(sort, at, ["by", "dir", "first"])
    if (sort["dir"] !== undefined && sort["dir"] !== "asc" && sort["dir"] !== "desc") no(`${at}.dir`, "is asc or desc")
    if (sort["first"] !== undefined && sort["dir"] !== undefined) no(at, "has either dir or first")
    if (field(sort["by"], `${at}.by`) && sort["first"] !== undefined) {
      values(sort["first"], `${at}.first`, sort["by"])
    }
  }
  for (const [index, count] of list(input["counts"], "counts", limits.counts).entries()) {
    const at = `counts[${index}]`
    if (!record(count, at)) continue
    only(count, at, ["label", "where", "sum"])
    text(count["label"], `${at}.label`)
    clauses(count["where"], `${at}.where`)
    // A running sum of fractions drifts as rows come and go; a sum of integers is exact.
    if (count["sum"] !== undefined && field(count["sum"], `${at}.sum`) && !integer(count["sum"])) {
      no(`${at}.sum`, `${count["sum"]} is not an integer field`)
    }
  }

  const template = (value: unknown, path: string): void => {
    if (!text(value, path, limits.templateLength)) return
    const parts = parseTemplate(value)
    if (typeof parts === "string") return no(path, parts)
    for (const part of parts) {
      if (typeof part === "string" || !field(part.field, path)) continue
      if (part.format === "word" && !words.has(part.field)) no(path, `words has no ${part.field}`)
      if (part.format === "ago" && !times.has(part.field)) no(path, `times has no ${part.field}`)
      if (["number", "tokens", "usd"].includes(part.format) && !numeric(part.field)) {
        no(path, `${part.field} is not a number`)
      }
    }
  }
  const instant = (value: unknown, path: string): void => {
    if (field(value, path) && !times.has(value)) no(path, `times has no ${value}`)
  }
  for (const [index, column] of list(input["columns"], "columns", limits.columns, 1).entries()) {
    const at = `columns[${index}]`
    if (!record(column, at)) continue
    only(column, at, ["label", "text", "span", "tone", "align", "sort"])
    text(column["label"], `${at}.label`)
    if ("text" in column === "span" in column) no(at, "has either text or span")
    if (Array.isArray(column["text"])) {
      for (const [position, entry] of list(column["text"], `${at}.text`, limits.templates, 1).entries()) {
        template(entry, `${at}.text[${position}]`)
      }
    } else if (column["text"] !== undefined) template(column["text"], `${at}.text`)
    const span = column["span"]
    if (span !== undefined && record(span, `${at}.span`)) {
      only(span, `${at}.span`, ["from", "to"])
      for (const [position, name] of list(span["from"], `${at}.span.from`, 4, 1).entries()) {
        instant(name, `${at}.span.from[${position}]`)
      }
      if (span["to"] !== undefined) instant(span["to"], `${at}.span.to`)
    }
    if (column["tone"] !== undefined && !words.has(column["tone"] as string)) {
      no(`${at}.tone`, "is a field that has words")
    }
    if (column["align"] !== undefined && column["align"] !== "start" && column["align"] !== "end") {
      no(`${at}.align`, "is start or end")
    }
    if (column["sort"] !== undefined) field(column["sort"], `${at}.sort`)
  }
  return problems
}
