/**
 * The package's own gate, unchanged, as one line of JSON: the exit code
 * `run.ts` would leave, and, for the second design, what each of its cases
 * showed the model. The suite's program runs against its real baseline; only
 * its output and its exit code are caught. `LOOP_EDITS` must hold `taps`, which
 * copy the requests and events the suite's subject already sees.
 */
import { join } from "node:path"
import type { Edit } from "./overlay.ts"
import { project, type Trace } from "./trace.ts"

const seen: Array<{ requests: Array<any>; events: Array<any> }> = []
const hits: Set<number> = (globalThis as any).__hits = new Set<number>()

/** Two copies out of the suite's `subject.ts`. They add nothing a run can observe. */
export const taps = (checkout: string): ReadonlyArray<Edit> => {
  const file = join(checkout, "packages/smithers/agent/regression/subject.ts")
  return [
    { file, find: "=> ({ requests: [], flowCalls: [] })", replace: "=> (globalThis.__suite?.case(), { requests: [], flowCalls: [] })" },
    { file, find: "recorder.requests.push(prompt)", replace: "recorder.requests.push(prompt); globalThis.__suite?.request(request)" },
    { file, find: "Effect.sync(() => collected.push(event))", replace: "Effect.sync(() => { globalThis.__suite?.event(event); return collected.push(event) })" }
  ]
}

if (import.meta.main) {
  ;(globalThis as any).__suite = {
    case: () => seen.push({ requests: [], events: [] }),
    request: (request: any) => seen.at(-1)!.requests.push(request),
    event: (event: any) => seen.at(-1)!.events.push(event)
  }
  console.log = () => {}
  const root = process.env["LOOP_ROOT"]!
  const [{ EvalRunHost, program }, suite, Effect] = await Promise.all([
    import(join(root, "run.ts")), import(join(root, "agent.eval.ts")), import(Bun.resolveSync("effect/Effect", root))
  ])
  let exit = -1
  let printed = ""
  const text = (value: string) => Effect.sync(() => { printed += value })
  const started = performance.now()
  await Effect.runPromise(program.pipe(Effect.provideService(EvalRunHost, {
    args: [], stdout: text, stderr: text,
    readBaseline: Effect.promise(() => Bun.file(join(root, "baseline.json")).text()),
    writeBaseline: () => Effect.die("the experiment never writes the baseline"),
    setExitCode: (code: number) => Effect.sync(() => { exit = code })
  })))
  const ms = performance.now() - started
  const message = (item: any): string => item.content.flatMap((part: any) => part.type === "text" ? [part.text] : []).join("")
  const scored = [...printed.matchAll(/^ {2}(\d\.\d{3}| {0,1}----) +(\S+)(?:.*\n {9}(.*))?/gm)].map(([, score, name, reason]) => ({ name, score, reason }))
  // The gate prints the observation only when it is wrong; that text is the outcome here.
  const traces = suite.cases.map(({ name }: { readonly name: string }, index: number): Trace => project({
    id: name,
    outcome: { answer: scored.find((line) => line.name === name)?.reason ?? scored.find((line) => line.name === name)?.score ?? "no score" },
    calls: [],
    events: seen[index]?.events ?? [],
    requests: (seen[index]?.requests ?? []).map((request) => ({ system: request.system.map((part: any) => part.text).join("\n"), messages: request.messages.map(message) }))
  }))
  process.stdout.write(`${JSON.stringify({ exit, ms, hits: [...hits], traces })}\n`)
  process.exit(0)
}
