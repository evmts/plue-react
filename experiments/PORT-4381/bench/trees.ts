/** Flow trees the benchmark and the tests generate for themselves, in a new temporary directory each time. */
import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/** `hooks.mjs` lets files under this prefix resolve the checkout's packages. */
export const temporary = (): string => fs.mkdtempSync(path.join(os.tmpdir(), "port-4381-"))

export interface FlowOptions {
  /** What the flow answers with, so an answer names the source that ran. */
  readonly says: string
  /** Extra payload fields, as source text. */
  readonly fields?: string
  readonly description?: string
  /** Relative specifier of a helper exporting `helper`, whose value is appended to the answer. */
  readonly helper?: string | undefined
  /** Statements placed before the declaration. */
  readonly before?: string
  /** More members of the declaration. */
  readonly members?: string
}

/** A flow in the form the repository's own flows take: a module-level payload schema and `Flow.make`. */
export const flowSource = ({ before, description, fields, helper, members, says }: FlowOptions): string =>
  `${helper === undefined ? "" : `import { helper } from ${JSON.stringify(helper)}\n`}import { Flow } from "@smthrs/flow"
import { Node } from "@smthrs/plan"
import * as Schema from "effect/Schema"
${before ?? ""}
const said = ${JSON.stringify(says)}${helper === undefined ? "" : ` + ":" + helper`}
const Request = Schema.Struct({ number: Schema.Number${fields === undefined ? "" : `, ${fields}`} })

export default Flow.make("generated", {
  description: ${JSON.stringify(description ?? `Says ${says}.`)},${members ?? ""}
  payload: Request,
  success: Schema.Struct({ said: Schema.Literal(said) }),
  body: () => Node.succeed({ said })
})
`

export const helperSource = (value: string): string => `export const helper: string = ${JSON.stringify(value)}\n`

export const write = (root: string, file: string, text: string | Uint8Array): void => {
  const target = path.join(root, file)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text)
}

/** Replaces a file the way editors that save atomically do. */
export const replace = (root: string, file: string, text: string): void => {
  const target = path.join(root, file)
  fs.writeFileSync(`${target}.saving`, text)
  fs.renameSync(`${target}.saving`, target)
}

/**
 * `count` flows in groups of ten. Every flow imports its group's helper, and every helper imports one shared module.
 * Each flow file is about the size of a real one (the median of the repository's own flows is a few kilobytes).
 */
export const grove = (root: string, count: number): void => {
  write(root, "shared/base.ts", `export const base: string = "b1"\n`)
  const padding = Array.from({ length: 40 }, (_, line) => `// Notes on how this flow behaves, line ${line}: ${"x".repeat(40)}`)
  for (let index = 0; index < count; index++) {
    const group = `group-${String(Math.floor(index / 10)).padStart(4, "0")}`
    if (index % 10 === 0) {
      write(root, `${group}/helper.ts`, `import { base } from "../shared/base.ts"\nexport const helper: string = "h1" + base\n`)
    }
    write(
      root,
      `${group}/flow-${index % 10}/flow.ts`,
      flowSource({ says: `v1-${index}`, helper: "../helper.ts", before: padding.join("\n") })
    )
  }
}
