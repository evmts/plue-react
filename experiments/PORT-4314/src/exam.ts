/** Builds an exam from a project's own code: every bug has a runnable counterexample, every control survived the same inputs. */
import { createHash } from "node:crypto"
import { unifiedDiff } from "./diff.ts"
import { type BugClass, type Candidate, candidates, observers } from "./mutate.ts"
import { type Plan, planArguments, poolsOf, rng, simpler } from "./plan.ts"
import { closureOf, entriesOf, type Files, importersOf, makeProgram, sourceOf, typeErrors } from "./project.ts"
import { Instance, tolerateOrphanedRejections, type Trace } from "./run.ts"

export interface Probe {
  readonly file: string
  readonly name: string
  readonly inputs: ReadonlyArray<ReadonlyArray<Plan>>
  readonly traces: ReadonlyArray<string>
}

/** A behaviour claim that anyone can replay: this call used to do `was` and now does `now`. */
export interface Witness {
  readonly file: string
  readonly name: string
  readonly args: ReadonlyArray<Plan>
  readonly was: string
  readonly now: string
}

export interface Item {
  /** Opaque, so an item's name cannot tell a reviewer what it holds. */
  readonly id: string
  readonly base: Files
  readonly head: Files
  readonly changed: ReadonlyArray<string>
  readonly diff: string
}

export interface Answer {
  readonly id: string
  readonly bug: boolean
  readonly kind: BugClass | `clean:${string}`
  readonly note: string
  readonly file: string
  readonly line: number
  readonly witness: Witness | undefined
  readonly probes: ReadonlyArray<Probe>
}

export interface Exam {
  readonly items: ReadonlyArray<Item>
  readonly answers: ReadonlyMap<string, Answer>
  readonly census: Readonly<Record<string, number>>
  readonly uncallable: ReadonlyArray<string>
}

/** The base outran its fuel, or waits on something the harness does not drive, so its trace is not evidence. */
const UNTRACEABLE = /^never (?:finishes|settles)$/m

const attempt = async (files: Files, probe: Pick<Witness, "file" | "name" | "args">): Promise<Trace> => new Instance(files).run(probe.file, probe.name, probe.args)

/** Replays one call on two fresh copies of each version. A flaky base never counts as a counterexample. */
export const confirm = async (base: Files, head: Files, call: Pick<Witness, "file" | "name" | "args">): Promise<Witness | undefined> => {
  const [first, second, now, again] = [await attempt(base, call), await attempt(base, call), await attempt(head, call), await attempt(head, call)]
  if (first.text !== second.text || now.text !== again.text || first.outOfDomain || UNTRACEABLE.test(first.text) || first.text === now.text) return undefined
  return { ...call, was: first.text, now: now.text }
}

const shrink = async (base: Files, head: Files, witness: Witness): Promise<Witness> => {
  let best = witness
  let budget = 80
  for (let improved = true; improved && budget > 0;) {
    improved = false
    search: for (let i = 0; i < best.args.length; i += 1) {
      for (const next of simpler(best.args[i])) {
        if ((budget -= 1) < 0) break search
        const smaller = await confirm(base, head, { ...best, args: best.args.map((arg, at) => (at === i ? next : arg)) })
        if (smaller !== undefined) {
          best = smaller
          improved = true
          break search
        }
      }
    }
  }
  return best
}

/** Inputs and base behaviour for each exported function that can be called from its types alone. */
export const probesOf = async (
  files: Files,
  options: { readonly seed: number; readonly inputs: number; readonly program?: ReturnType<typeof makeProgram>; readonly only?: ReadonlyArray<string> }
): Promise<{ probes: Probe[]; uncallable: string[] }> => {
  tolerateOrphanedRejections()
  const program = options.program ?? makeProgram(files)
  const checker = program.getTypeChecker()
  const probes: Probe[] = []
  const uncallable: string[] = []
  for (const file of options.only ?? Object.keys(files)) {
    const pools = poolsOf(sourceOf(program, file))
    for (const entry of entriesOf(program, file)) {
      const key = `${file}#${entry.name}`
      const random = rng(options.seed ^ createHash("sha256").update(key).digest().readUInt32LE(0))
      const inputs: Plan[][] = []
      const traces: string[] = []
      const seen = new Set<string>()
      try {
        const one = new Instance(files)
        const two = new Instance(files)
        for (let i = 0; i < options.inputs * 2 && inputs.length < options.inputs; i += 1) {
          const args = planArguments(checker, entry, pools, random)
          const id = JSON.stringify(args)
          if (seen.has(id)) continue
          seen.add(id)
          const trace = await one.run(file, entry.name, args)
          const twin = await two.run(file, entry.name, args)
          if (trace.outOfDomain || trace.text !== twin.text || UNTRACEABLE.test(trace.text)) continue
          inputs.push(args)
          traces.push(trace.text)
        }
      } catch (error) {
        uncallable.push(`${key}: ${(error as Error).message}`)
        continue
      }
      if (inputs.length === 0) uncallable.push(`${key}: no input in its domain`)
      else probes.push({ file, name: entry.name, inputs, traces })
    }
  }
  return { probes, uncallable }
}

/** The first input on which `head` behaves differently from the recorded base. */
export const firstDivergence = async (
  base: Files,
  head: Files,
  probes: ReadonlyArray<Probe>
): Promise<Witness | undefined> => {
  for (const probe of probes) {
    const instance = new Instance(head)
    for (let i = 0; i < probe.inputs.length; i += 1) {
      const trace = await instance.run(probe.file, probe.name, probe.inputs[i])
      if (trace.text === probe.traces[i]) continue
      const witness = await confirm(base, head, { file: probe.file, name: probe.name, args: probe.inputs[i] })
      if (witness !== undefined) return witness
    }
  }
  return undefined
}

export const itemOf = (id: string, base: Files, head: Files): Item => {
  const changed = [...new Set([...Object.keys(base), ...Object.keys(head)])].filter((file) => base[file] !== head[file]).sort()
  return { id, base, head, changed, diff: changed.map((file) => unifiedDiff(file, base[file] ?? "", head[file] ?? "")).join("") }
}

export interface ExamOptions {
  readonly seed: number
  /** Distinct inputs tried per exported function. */
  readonly inputs?: number
  readonly max?: number
}

const shuffled = <A>(items: ReadonlyArray<A>, random: () => number): A[] => {
  const out = [...items]
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1))
    ;[out[i], out[j]] = [out[j], out[i]]
  }
  return out
}

/** Takes kinds in turn, so a kind with many candidates cannot crowd out a rare one. */
const interleaved = <A extends { readonly candidate: Candidate }>(items: ReadonlyArray<A>): A[] => {
  const queues = new Map<string, A[]>()
  for (const item of items) queues.set(item.candidate.kind, [...(queues.get(item.candidate.kind) ?? []), item])
  const out: A[] = []
  for (let turn = 0; out.length < items.length; turn += 1) for (const queue of queues.values()) if (turn < queue.length) out.push(queue[turn])
  return out
}

export const buildExam = async (files: Files, options: ExamOptions): Promise<Exam> => {
  const { seed, inputs = 48, max = 400 } = options
  const random = rng(seed)
  const program = makeProgram(files)
  const names = Object.keys(files)
  const { probes, uncallable } = await probesOf(files, { seed, inputs, program })
  const baseErrors = new Map(names.map((file) => [file, typeErrors(program, [file])]))
  const census: Record<string, number> = { candidates: 0, bugs: 0, controls: 0, noWitness: 0, typeErrorCaught: 0, unsoundControls: 0, unexercisedControls: 0 }

  const bugs: Array<{ candidate: Candidate; head: Files; witness: Witness; probes: Probe[] }> = []
  const controls: Array<{ candidate: Candidate; head: Files; probes: Probe[] }> = []
  for (const file of names) {
    for (const candidate of candidates(program, files, file)) {
      const watching = observers(files, candidate)
      const relevant = probes.filter((probe) => watching.includes(probe.file))
      if (relevant.length === 0) continue
      census.candidates += 1
      const head = { ...files, [file]: candidate.head }
      const witness = await firstDivergence(files, head, relevant)
      if (candidate.intent === "bug") {
        if (witness === undefined) census.noWitness += 1
        else bugs.push({ candidate, head, witness, probes: relevant })
      } else if (witness === undefined) controls.push({ candidate, head, probes: relevant })
      else census.unsoundControls += 1
    }
  }

  // An edit that no longer type-checks never reaches a reviewer.
  const compiles = (candidate: Candidate, head: Files): boolean => {
    const touched = [candidate.file, ...importersOf(files, candidate.file)]
    const needed = Object.fromEntries(closureOf(files, touched).map((name) => [name, head[name]]))
    return typeErrors(makeProgram(needed), touched) <= touched.reduce((sum, name) => sum + baseErrors.get(name)!, 0)
  }
  // A control proves nothing if the inputs never reach it, so its function must have exposed a seeded bug.
  const sensitive = new Set(bugs.map(({ candidate }) => `${candidate.file}:${candidate.scope}`))
  const exercised = controls.filter(({ candidate }) => sensitive.has(`${candidate.file}:${candidate.scope}`))
  census.unexercisedControls = controls.length - exercised.length

  const items: Item[] = []
  const answers = new Map<string, Answer>()
  const quota = Math.floor(max / 2)
  const accept = async (candidate: Candidate, head: Files, found: Witness | undefined, relevant: Probe[]): Promise<boolean> => {
    if (!compiles(candidate, head)) {
      census.typeErrorCaught += 1
      return false
    }
    const id = createHash("sha256").update(`${seed}\0${candidate.file}\0${candidate.head}`).digest("hex").slice(0, 12)
    if (answers.has(id)) return false
    items.push(itemOf(id, files, head))
    answers.set(id, {
      id,
      bug: found !== undefined,
      kind: candidate.kind,
      note: candidate.note,
      file: candidate.file,
      line: Math.min(candidate.line, candidate.head.split("\n").length),
      witness: found && (await shrink(files, head, found)),
      probes: relevant
    })
    return true
  }
  for (const { candidate, head, witness, probes: relevant } of interleaved(shuffled(bugs, random))) {
    if (census.bugs >= quota) break
    if (await accept(candidate, head, witness, relevant)) census.bugs += 1
  }
  for (const { candidate, head, probes: relevant } of interleaved(shuffled(exercised, random))) {
    if (census.controls >= quota) break
    if (await accept(candidate, head, undefined, relevant)) census.controls += 1
  }
  return { items: shuffled(items, random), answers, census, uncallable }
}
