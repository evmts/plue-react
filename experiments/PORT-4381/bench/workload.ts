/** The two trees the timings use, each with one more flow, `zz-agent`, that plays the one an agent is writing. */
import * as fs from "node:fs"
import * as path from "node:path"
import { fileURLToPath } from "node:url"
import { flowSource, grove, helperSource, temporary, write } from "./trees.ts"

export interface Workload {
  readonly root: string
  readonly shared?: {
    readonly file: string
    readonly text: (value: string) => string
    readonly flows: number
    readonly user: string
    readonly answer: (value: string) => string
  }
}

const checkout = process.env.SMITHERS_ROOT ?? fileURLToPath(new URL("../../../", import.meta.url))

/** `real` is a copy of this repository's own `.smithers/flows`, with links to everything its flows import by path. */
export const build = (tree: string): Workload => {
  const base = temporary()
  const root = path.join(base, ".smithers/flows")
  const agent = () => {
    write(root, "zz-agent/helper.ts", helperSource("h0"))
    write(root, "zz-agent/flow.ts", flowSource({ says: "e0", helper: "./helper.ts" }))
  }
  if (tree === "real") {
    const source = path.join(checkout, ".smithers/flows")
    fs.cpSync(source, root, { recursive: true, filter: (from) => path.basename(from) !== "node_modules" })
    for (const name of fs.readdirSync(checkout)) {
      if (name !== ".smithers") fs.symlinkSync(path.join(checkout, name), path.join(base, name))
    }
    agent()
    return { root }
  }
  const count = Number(tree.split(":")[1])
  grove(root, count)
  agent()
  return {
    root,
    shared: {
      file: "shared/base.ts",
      text: (value) => `export const base: string = ${JSON.stringify(value)}\n`,
      flows: count + 1,
      user: "group-0000/flow-3",
      answer: (value) => `v1-3:h1${value}`
    }
  }
}
