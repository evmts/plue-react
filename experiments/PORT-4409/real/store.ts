/**
 * A small repository on plain files. A tree is a sorted list of paths and content digests. The target is an append-only
 * list of numbered files: landing creates the next number and fails when somebody else already has.
 *
 *   blobs/<digest>          file contents
 *   trees/<digest>.json     [[path, blob], ...]
 *   target/<number>.json    what the target was moved onto, by whom, and why it was allowed
 *   changes/<digest>.json   a change: its edits
 *   letters.jsonl           what people handed in: proposals, approvals, withdrawals
 *   ledger.jsonl            every execution that finished: key, check, verdict
 *   outcomes.jsonl          changes sent back or held, with the comparison that says why
 */

import { createHash } from "node:crypto"
import {
  appendFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  writeFileSync
} from "node:fs"
import { join } from "node:path"
import type { Certificate, Key, View } from "../src/evidence.ts"

/** Replaces the one place where `find` stands. */
export interface Edit {
  readonly path: string
  readonly find: string
  readonly replace: string
}

export interface Change {
  readonly id: number
  readonly title: string
  readonly author: string
  readonly edits: ReadonlyArray<Edit>
}

/** A person's approval of exactly these edits. It covers no later revision. */
export interface Approval {
  readonly by: string
  readonly kind: "person" | "agent"
  readonly digest: string
}

export type Letter =
  | { readonly _tag: "propose"; readonly id: number; readonly digest: string; readonly at: number }
  | { readonly _tag: "approve"; readonly id: number; readonly approval: Approval; readonly at: number }
  | { readonly _tag: "withdraw"; readonly id: number; readonly at: number }
  | { readonly _tag: "close"; readonly at: number }

/** One change on the target. A commit pushed past the queue has no approval. */
export interface Landed {
  readonly id: number
  readonly rev: number
  readonly digest: string
  readonly approval: Approval | undefined
}

export interface Position {
  readonly number: number
  readonly tree: string
  readonly landed: ReadonlyArray<Landed>
  readonly foreign: boolean
  /** The justification, when the evidence queue moved the target. */
  readonly certificate: Certificate | undefined
  /** Earlier changes, still waiting, that this landing passed. */
  readonly overtook?: ReadonlyArray<number>
  readonly at: number
}

export interface CheckDefinition {
  readonly id: number
  readonly name: string
  /** Files, or directories ending in `/`, that the check may read. Nothing else is there when it runs. */
  readonly inputs: ReadonlyArray<string>
  readonly command: ReadonlyArray<string>
}

/** Why a change went back to its author, or waits. */
export interface Outcome {
  readonly kind: "returned" | "rejected" | "held" | "refused"
  readonly id: number
  readonly rev: number
  readonly digest: string
  /** `undefined` when the change does not apply. */
  readonly check: string | undefined
  readonly failing: Key | undefined
  readonly passing: Key | undefined
  /** The target the comparison was made on. */
  readonly tree: string
  readonly at: number
}

export interface LedgerLine {
  readonly key: Key
  readonly check: string
  readonly passed: boolean
  readonly milliseconds: number
  readonly at: number
}

type Files = ReadonlyMap<string, string>

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex")

const toolchain = `node ${process.version} ${process.platform} ${process.arch}`

const jsonLines = <A>(path: string): ReadonlyArray<A> =>
  existsSync(path)
    // A line cut short by a crash was never acknowledged: it is not there.
    ? readFileSync(path, "utf8").split("\n").slice(0, -1).filter((line) => line !== "").flatMap((line) => {
      try {
        return [JSON.parse(line) as A]
      } catch {
        return []
      }
    })
    : []

/** Publishes a finished file under a name nobody has taken. */
const claim = (draft: string, path: string): boolean => {
  try {
    linkSync(draft, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
    throw error
  }
}

export type Store = ReturnType<typeof openStore>

export const openStore = (root: string) => {
  for (const directory of ["blobs", "trees", "target", "changes", "boxes", "luck", "passes"]) {
    mkdirSync(join(root, directory), { recursive: true })
  }
  const whole = (path: string, text: string): void => {
    if (existsSync(path)) return
    const draft = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}`
    writeFileSync(draft, text)
    renameSync(draft, path)
  }
  const blob = (text: string): string => {
    const digest = sha256(text)
    whole(join(root, "blobs", digest), text)
    return digest
  }
  const read = (digest: string): string => readFileSync(join(root, "blobs", digest), "utf8")
  const known = new Map<string, Files>()
  const files = (tree: string): Files => {
    let found = known.get(tree)
    if (found === undefined) {
      found = new Map(JSON.parse(readFileSync(join(root, "trees", `${tree}.json`), "utf8")))
      known.set(tree, found)
    }
    return found
  }
  const save = (contents: Files): string => {
    const text = JSON.stringify([...contents].sort(([left], [right]) => left < right ? -1 : 1))
    const digest = sha256(text)
    whole(join(root, "trees", `${digest}.json`), text)
    return digest
  }

  /** The tree with a change applied, or `undefined` when an edit does not fit. */
  const apply = (tree: string, change: Change): string | undefined => {
    const contents = new Map(files(tree))
    for (const edit of change.edits) {
      const held = contents.get(edit.path)
      if (held === undefined) return undefined
      const pieces = read(held).split(edit.find)
      if (pieces.length !== 2) return undefined
      contents.set(edit.path, blob(pieces.join(edit.replace)))
    }
    return save(contents)
  }

  const checks = (tree: string): ReadonlyArray<CheckDefinition> => {
    const declared = files(tree).get("checks.json")
    return declared === undefined ? [] : JSON.parse(read(declared)).checks
  }
  const inputs = (tree: string, check: CheckDefinition): ReadonlyArray<readonly [string, string]> =>
    [...files(tree)].filter(([path]) =>
      check.inputs.some((input) => input.endsWith("/") ? path.startsWith(input) : path === input)
    ).sort(([left], [right]) => left < right ? -1 : 1)
  const keyOf = (tree: string, check: CheckDefinition): Key =>
    sha256(JSON.stringify(["evidence/1", toolchain, check.name, check.command, inputs(tree, check)]))
  const views = new Map<string, View>()

  return {
    root,
    save: (contents: Readonly<Record<string, string>>): string =>
      save(new Map(Object.entries(contents).map(([path, text]) => [path, blob(text)]))),
    files,
    read,
    apply,
    checks,
    keyOf,
    /** The key of every check on a tree. */
    view: (tree: string): View => {
      let view = views.get(tree)
      if (view === undefined) {
        view = new Map(checks(tree).map((check) => [check.id, keyOf(tree, check)]))
        views.set(tree, view)
      }
      return view
    },
    /** Writes the files a check may read (or the whole tree) into a directory and returns it. */
    box: (tree: string, check: CheckDefinition | undefined): string => {
      const name = check === undefined ? `tree-${tree}` : `key-${keyOf(tree, check)}`
      const path = join(root, "boxes", name)
      if (existsSync(path)) return path
      const draft = `${path}.${process.pid}`
      for (const [file, digest] of check === undefined ? files(tree) : inputs(tree, check)) {
        mkdirSync(join(draft, file, ".."), { recursive: true })
        writeFileSync(join(draft, file), read(digest))
      }
      mkdirSync(draft, { recursive: true })
      try {
        renameSync(draft, path)
      } catch {
        // Another process made the same directory first.
      }
      return path
    },
    addChange: (change: Change): string => {
      const text = JSON.stringify(change)
      const digest = sha256(text)
      whole(join(root, "changes", `${digest}.json`), text)
      return digest
    },
    change: (digest: string): Change => JSON.parse(readFileSync(join(root, "changes", `${digest}.json`), "utf8")),
    send: (letter: Letter): void => appendFileSync(join(root, "letters.jsonl"), `${JSON.stringify(letter)}\n`),
    letters: (): ReadonlyArray<Letter> => jsonLines(join(root, "letters.jsonl")),
    record: (line: LedgerLine): void => appendFileSync(join(root, "ledger.jsonl"), `${JSON.stringify(line)}\n`),
    ledger: (): ReadonlyArray<LedgerLine> => jsonLines(join(root, "ledger.jsonl")),
    note: (outcome: Outcome): void => appendFileSync(join(root, "outcomes.jsonl"), `${JSON.stringify(outcome)}\n`),
    outcomes: (): ReadonlyArray<Outcome> => jsonLines(join(root, "outcomes.jsonl")),
    /** Every position the target has had, oldest first. */
    target: (): ReadonlyArray<Position> =>
      readdirSync(join(root, "target")).filter((name) => /^\d{6}\.json$/.test(name)).sort().map((name) =>
        JSON.parse(readFileSync(join(root, "target", name), "utf8"))
      ),
    /** Moves the target from `after` to the next position. False when the target has moved since. */
    move: (after: number, next: Omit<Position, "number">): boolean => {
      const path = join(root, "target", `${String(after + 1).padStart(6, "0")}.json`)
      const draft = join(root, "boxes", `position-${process.pid}-${Math.random().toString(36).slice(2)}`)
      if (existsSync(path)) return false
      writeFileSync(draft, JSON.stringify({ number: after + 1, ...next }))
      return claim(draft, path)
    }
  }
}
