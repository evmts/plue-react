/**
 * What an agent does while it writes flows and uses them, and what goes wrong on the way.
 *
 * Every step edits files, sends one request and names the answer that is right for the files as they are then.
 */
import * as fs from "node:fs"
import * as path from "node:path"
import type { Arm } from "../arms/arm.ts"
import { call, list, type Reply } from "./client.ts"
import { flowSource, helperSource, replace, write } from "./trees.ts"

export interface Step {
  readonly label: string
  readonly act?: (root: string) => void
  readonly ask: (arm: Arm) => Promise<string>
  readonly expect: string
}
export interface Scenario {
  readonly name: string
  readonly kind: "session" | "adverse"
  readonly setup: (root: string) => void
  readonly steps: ReadonlyArray<Step>
}

/** The answer, or `refused`. Which code refuses is the arm's own business. */
const shown = (reply: Reply) => reply.ok ? reply.text : "refused"
const run = (name: string, input: unknown = { number: 1 }) => async (arm: Arm) => shown(await call(arm, name, input))
const listed = (name: string) => async (arm: Arm) => (await list(arm)).get(name) ?? "absent"
/** Whether a listing holds a name at all; a flow that is listed as unusable counts as absent. */
const later = (ms: number, act: () => void) => setTimeout(act, ms)
const settle = 60

const nfc = "caf\u00e9"
const nfd = "cafe\u0301"
const odd = "say hi #1 100%?"

const sibling = (root: string) => write(root, "steady/flow.ts", flowSource({ says: "steady" }))
const siblingSteps: ReadonlyArray<Step> = [
  { label: "the other flow still runs", ask: run("steady"), expect: "steady" },
  { label: "the other flow is still listed", ask: listed("steady"), expect: "Says steady. (number)" }
]

export const scenarios: ReadonlyArray<Scenario> = [
  {
    name: "edit a flow",
    kind: "session",
    setup: (root) => write(root, "review/flow.ts", flowSource({ says: "v1" })),
    steps: [
      { label: "call before any edit", ask: run("review"), expect: "v1" },
      { label: "list before any edit", ask: listed("review"), expect: "Says v1. (number)" },
      {
        label: "call after an in-place edit",
        act: (root) => write(root, "review/flow.ts", flowSource({ says: "v2" })),
        ask: run("review"),
        expect: "v2"
      },
      {
        label: "call after an atomic save",
        act: (root) => replace(root, "review/flow.ts", flowSource({ says: "v3" })),
        ask: run("review"),
        expect: "v3"
      },
      {
        label: "call with a field just added",
        act: (root) => replace(root, "review/flow.ts", flowSource({ says: "v4", fields: "title: Schema.String" })),
        ask: run("review", { number: 1, title: "t" }),
        expect: "v4"
      },
      { label: "call without the new field", ask: run("review"), expect: "refused" },
      { label: "list shows the new field", ask: listed("review"), expect: "Says v4. (number, title)" },
      {
        label: "call after restoring the first version",
        act: (root) => replace(root, "review/flow.ts", flowSource({ says: "v1" })),
        ask: run("review"),
        expect: "v1"
      },
      {
        label: "call after an edit that keeps size and modification time",
        act: (root) => {
          const file = path.join(root, "review/flow.ts")
          const { atime, mtime } = fs.statSync(file)
          write(root, "review/flow.ts", flowSource({ says: "v9" }))
          fs.utimesSync(file, atime, mtime)
        },
        ask: run("review"),
        expect: "v9"
      }
    ]
  },
  {
    name: "edit a helper",
    kind: "session",
    setup: (root) => {
      write(root, "lib/deep.ts", `export const deep: string = "d1"\n`)
      write(root, "lib/helper.ts", `import { deep } from "./deep.ts"\nexport const helper: string = "h1" + deep\n`)
      write(root, "one/flow.ts", flowSource({ says: "one", helper: "../lib/helper.ts" }))
      write(root, "two/flow.ts", flowSource({ says: "two", helper: "../lib/helper.ts" }))
      write(root, "typed/fields.ts", `import * as Schema from "effect/Schema"\nexport const extra = { title: Schema.String }\n`)
      write(
        root,
        "typed/flow.ts",
        flowSource({ says: "typed", fields: "...extra", before: `import { extra } from "./fields.ts"` })
      )
    },
    steps: [
      { label: "call before any edit", ask: run("one"), expect: "one:h1d1" },
      {
        label: "first user after a helper edit",
        act: (root) =>
          replace(root, "lib/helper.ts", `import { deep } from "./deep.ts"\nexport const helper: string = "h2" + deep\n`),
        ask: run("one"),
        expect: "one:h2d1"
      },
      { label: "second user after the same edit", ask: run("two"), expect: "two:h2d1" },
      {
        label: "after an edit two imports away",
        act: (root) => replace(root, "lib/deep.ts", `export const deep: string = "d2"\n`),
        ask: run("two"),
        expect: "two:h2d2"
      },
      { label: "list before a shared field changes", ask: listed("typed"), expect: "Says typed. (number, title)" },
      {
        label: "list after a shared field changes",
        act: (root) =>
          replace(root, "typed/fields.ts", `import * as Schema from "effect/Schema"\nexport const extra = { subject: Schema.String }\n`),
        ask: listed("typed"),
        expect: "Says typed. (number, subject)"
      },
      { label: "call with the changed shared field", ask: run("typed", { number: 1, subject: "s" }), expect: "typed" }
    ]
  },
  {
    name: "add, move, hide and delete flows",
    kind: "session",
    setup: sibling,
    steps: [
      { label: "call before the flow exists", ask: run("fresh"), expect: "refused" },
      {
        label: "call a flow just written",
        act: (root) => write(root, "fresh/flow.ts", flowSource({ says: "fresh" })),
        ask: run("fresh"),
        expect: "fresh"
      },
      { label: "list a flow just written", ask: listed("fresh"), expect: "Says fresh. (number)" },
      {
        label: "call a flow by its new name",
        act: (root) => fs.renameSync(path.join(root, "fresh"), path.join(root, "moved")),
        ask: run("moved"),
        expect: "fresh"
      },
      { label: "call a flow by its old name", ask: run("fresh"), expect: "refused" },
      {
        label: "call a flow its author just hid",
        act: (root) => replace(root, "moved/flow.ts", flowSource({ says: "fresh", members: " modelInvocable: false," })),
        ask: run("moved"),
        expect: "refused"
      },
      { label: "list a flow its author just hid", ask: listed("moved"), expect: "absent" },
      {
        label: "call a flow just deleted",
        act: (root) => fs.renameSync(path.join(root, "steady/flow.ts"), path.join(root, "steady/old.txt")),
        ask: run("steady"),
        expect: "refused"
      },
      { label: "list a flow just deleted", ask: listed("steady"), expect: "absent" }
    ]
  },
  {
    name: "a flow that does not parse",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, "review/flow.ts", flowSource({ says: "v1" }))
    },
    steps: [
      { label: "call before the mistake", ask: run("review"), expect: "v1" },
      {
        label: "call with the mistake in place",
        act: (root) => replace(root, "review/flow.ts", flowSource({ says: "v2" }).replace("success:", "success")),
        ask: run("review"),
        expect: "refused"
      },
      ...siblingSteps,
      {
        label: "call after the mistake is fixed",
        act: (root) => replace(root, "review/flow.ts", flowSource({ says: "v2" })),
        ask: run("review"),
        expect: "v2"
      }
    ]
  },
  {
    name: "a save that is still landing",
    kind: "adverse",
    setup: (root) => write(root, "review/flow.ts", flowSource({ says: "v1" })),
    steps: [
      { label: "call before the save", ask: run("review"), expect: "v1" },
      {
        label: "call while the second half is missing",
        act: (root) => {
          const next = flowSource({ says: "v2" })
          write(root, "review/flow.ts", next.slice(0, next.length / 2))
          later(settle, () => fs.appendFileSync(path.join(root, "review/flow.ts"), next.slice(next.length / 2)))
        },
        ask: run("review"),
        expect: "v2"
      },
      {
        label: "call while the file is empty",
        act: (root) => {
          write(root, "review/flow.ts", "")
          later(settle, () => write(root, "review/flow.ts", flowSource({ says: "v3" })))
        },
        ask: run("review"),
        expect: "v3"
      },
      {
        label: "call between delete and create",
        act: (root) => {
          fs.renameSync(path.join(root, "review/flow.ts"), path.join(root, "review/flow.bak"))
          later(settle, () => write(root, "review/flow.ts", flowSource({ says: "v4" })))
        },
        ask: run("review"),
        expect: "v4"
      }
    ]
  },
  {
    name: "a save that was interrupted",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, "review/helper.ts", helperSource("h1"))
      write(root, "review/flow.ts", flowSource({ says: "v1", helper: "./helper.ts" }))
    },
    steps: [
      { label: "call before the save", ask: run("review"), expect: "v1:h1" },
      {
        label: "call with half a helper on disk",
        act: (root) => write(root, "review/helper.ts", helperSource("h2").slice(0, 20)),
        ask: run("review"),
        expect: "refused"
      },
      ...siblingSteps,
      {
        label: "call after the helper is written again",
        act: (root) => write(root, "review/helper.ts", helperSource("h3")),
        ask: run("review"),
        expect: "v1:h3"
      },
      {
        label: "call with the helper gone",
        act: (root) => fs.renameSync(path.join(root, "review/helper.ts"), path.join(root, "review/helper.bak")),
        ask: run("review"),
        expect: "refused"
      },
      {
        label: "call after the helper returns",
        act: (root) => write(root, "review/helper.ts", helperSource("h4")),
        ask: run("review"),
        expect: "v1:h4"
      }
    ]
  },
  {
    name: "a module that throws, and one that never finishes",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, "throws/flow.ts", flowSource({ says: "throws", before: `throw new Error("at load")` }))
      write(root, "waits/flow.ts", flowSource({ says: "waits", before: "await new Promise(() => setInterval(() => {}, 60_000))" }))
    },
    steps: [
      ...siblingSteps,
      { label: "the one that throws is refused", ask: run("throws"), expect: "refused" }
    ]
  },
  {
    name: "two directories with one name (composed and decomposed)",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, `${nfc}/flow.ts`, flowSource({ says: "composed" }))
      write(root, `${nfd}/flow.ts`, flowSource({ says: "decomposed" }))
    },
    steps: [...siblingSteps, { label: "the shared name is refused", ask: run(nfc), expect: "refused" }]
  },
  {
    name: "a child named self",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, "domains/flow.ts", flowSource({ says: "domains" }))
      write(root, "domains/self/flow.ts", flowSource({ says: "domains-self" }))
    },
    steps: siblingSteps
  },
  {
    name: "odd names",
    kind: "adverse",
    setup: (root) => {
      write(root, `${nfd}/flow.ts`, flowSource({ says: "accent" }))
      write(root, "\u6771\u4eac/\u{1f980}/flow.ts", flowSource({ says: "tokyo" }))
      write(root, `${odd}/helper.ts`, helperSource("h1"))
      write(root, `${odd}/flow.ts`, flowSource({ says: "odd", helper: "./helper.ts" }))
    },
    steps: [
      { label: "a decomposed name asked for composed", ask: run(nfc), expect: "accent" },
      { label: "names outside the basic plane", ask: run("\u6771\u4eac/\u{1f980}"), expect: "tokyo" },
      { label: "a name with URL syntax in it", ask: run(odd), expect: "odd:h1" },
      {
        label: "the same after a helper edit",
        act: (root) => replace(root, `${odd}/helper.ts`, helperSource("h2")),
        ask: run(odd),
        expect: "odd:h2"
      }
    ]
  },
  {
    name: "odd encodings",
    kind: "adverse",
    setup: (root) => {
      sibling(root)
      write(root, "bom/flow.ts", `\ufeff${flowSource({ says: "bom" })}`)
      write(root, "crlf/flow.ts", flowSource({ says: "crlf" }).replaceAll("\n", "\r\n"))
      write(root, "latin/flow.ts", Buffer.from(flowSource({ says: "latin", before: "// caf\u00e9" }), "latin1"))
      write(root, "wide/flow.ts", Buffer.from(`\ufeff${flowSource({ says: "wide" })}`, "utf16le"))
    },
    steps: [
      { label: "a byte order mark", ask: run("bom"), expect: "bom" },
      { label: "Windows line ends", ask: run("crlf"), expect: "crlf" },
      { label: "a comment that is not UTF-8", ask: run("latin"), expect: "latin" },
      { label: "a UTF-16 file is refused", ask: run("wide"), expect: "refused" },
      ...siblingSteps
    ]
  }
]
