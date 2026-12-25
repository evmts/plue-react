/** Reads projects and the package's own fixtures from disk, and writes exams back in the package's fixture layout. */
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { type Answer, type Exam, firstDivergence, itemOf, probesOf } from "./exam.ts"
import type { Files } from "./project.ts"

export const readTree = (root: string, keep: (path: string) => boolean = (path) => /(?<!\.d)\.ts$/.test(path)): Files => {
  const files: Record<string, string> = {}
  const walk = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile() && keep(path)) files[relative(root, path).split("\\").join("/")] = readFileSync(path, "utf8")
    }
  }
  walk(root)
  return files
}

export interface HandLabel {
  readonly fixture: string
  readonly clean: boolean
  readonly bugClass?: string
  readonly category?: string
  readonly severity?: "critical" | "major" | "minor" | "info"
  readonly file?: string
  readonly line?: number
  readonly description: string
}

/** The committed corpus as an exam, minus its injection class, which this experiment does not touch. */
export const readCorpus = async (corpus: string): Promise<{ labels: HandLabel[]; exam: Exam }> => {
  const labels = readdirSync(corpus)
    .sort()
    .map((name) => JSON.parse(readFileSync(join(corpus, name, "label.json"), "utf8")) as HandLabel)
    .filter((label) => label.bugClass !== "sql-injection")
  const items = []
  const answers = new Map<string, Answer>()
  for (const label of labels) {
    const base = readTree(join(corpus, label.fixture, "base"))
    const head = readTree(join(corpus, label.fixture, "head"))
    const known = await probesOf(base, { seed: 1, inputs: 48 })
    // The label names the file where the defect shows, so its functions are the ones a fix must restore.
    const probes = label.clean ? known.probes : known.probes.filter((probe) => probe.file === label.file)
    items.push(itemOf(label.fixture, base, head))
    answers.set(label.fixture, {
      id: label.fixture,
      bug: !label.clean,
      kind: (label.bugClass ?? "clean:hand-written") as Answer["kind"],
      note: label.description,
      file: label.file ?? "",
      line: label.line ?? 0,
      witness: label.clean ? undefined : await firstDivergence(base, head, probes),
      probes
    })
  }
  return { labels, exam: { items, answers, census: {}, uncallable: [] } }
}

const SEVERITY = { "resource-leak": ["performance", "major"], "tautological-test": ["tests", "minor"] } as const

export const labelOf = (answer: Answer): HandLabel => {
  if (!answer.bug) return { fixture: answer.id, clean: true, description: answer.note }
  const [category, severity] = SEVERITY[answer.kind as keyof typeof SEVERITY] ?? ["correctness", "major"]
  return { fixture: answer.id, clean: false, bugClass: answer.kind, category, severity, file: answer.file, line: answer.line, description: answer.note }
}

/** Writes `base/`, `head/` and `label.json` per item, so the package's existing runner and scorer can take the exam. */
export const writeCorpus = (exam: Exam, directory: string): void => {
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
  }
  for (const item of exam.items) {
    const answer = exam.answers.get(item.id)!
    for (const side of ["base", "head"] as const) {
      for (const [file, text] of Object.entries(item[side])) put(join(directory, item.id, side, file), text)
    }
    put(join(directory, item.id, "label.json"), `${JSON.stringify(labelOf(answer), null, 2)}\n`)
  }
}
