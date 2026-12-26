/** The jobs every approach runs. The same files, commands and order for each. */
import type * as FileSet from "@smthrs/plan/FileSet"
import { createRequire } from "node:module"
import { join } from "node:path"
import type { CommandStep } from "../src/host.ts"
import type { Declarations, Declared } from "./engine.ts"

const tsc = createRequire(import.meta.url).resolve("typescript/lib/tsc.js")
const agentScript = join(import.meta.dirname, "agent.mjs")

const glob = (...include: [string, ...Array<string>]): FileSet.Glob => ({ _tag: "Glob", include })
const tree = (path: string): FileSet.TreeArtifact => ({ _tag: "TreeArtifact", path })
const range = <A>(count: number, make: (index: number) => A): Array<A> => Array.from({ length: count }, (_, index) => make(index))

export interface Workload {
  readonly name: string
  readonly files: Readonly<Record<string, string>>
  readonly steps: ReadonlyArray<CommandStep>
  /** Ways a flow author could describe the same steps to today's planner. */
  readonly declared: Readonly<Record<string, Declarations>>
}

const modules = 24

/** A small monorepo: `core`, packages built against core's output, and packages that stand alone. */
export const builds = (dependents: number, alone: number): Workload => {
  const names = ["core", ...range(dependents, (index) => `lib${index}`), ...range(alone, (index) => `tool${index}`)]
  const files: Record<string, string> = {}
  for (const name of names) {
    files[`packages/${name}/tsconfig.json`] = JSON.stringify({
      compilerOptions: {
        rootDir: "src", outDir: "dist", declaration: true, strict: true, target: "es2022",
        module: "esnext", moduleResolution: "bundler", types: [], lib: ["es2022"], skipLibCheck: true
      },
      include: ["src"]
    })
    for (let index = 0; index < modules; index++) {
      files[`packages/${name}/src/m${index}.ts`] = [
        index === 0 ? "" : `import { v${index - 1} } from "./m${index - 1}.js"`,
        `export interface S${index} { readonly id: number; readonly tags: ReadonlyArray<string> }`,
        `export const v${index} = (s: S${index}): number => s.id + s.tags.length${index === 0 ? "" : ` + v${index - 1}(s)`}`
      ].join("\n") + "\n"
    }
    files[`packages/${name}/src/index.ts`] = name.startsWith("lib")
      ? `import { v${modules - 1} } from "../../core/dist/m${modules - 1}.js"\nexport const total = v${modules - 1}({ id: 1, tags: ["${name}"] })\n`
      : `export * from "./m${modules - 1}.js"\n`
  }
  const sources = (name: string) => [`packages/${name}/tsconfig.json`, `packages/${name}/src/index.ts`,
    ...range(modules, (index) => `packages/${name}/src/m${index}.ts`)]
  const outputs = (name: string) => ["index", ...range(modules, (index) => `m${index}`)]
    .flatMap((file) => [`packages/${name}/dist/${file}.js`, `packages/${name}/dist/${file}.d.ts`])
  const declare = (make: (name: string) => Declared): Declarations => new Map(names.map((name) => [name, make(name)]))
  const needsCore = (name: string) => name.startsWith("lib")
  return {
    name: "builds",
    files,
    steps: names.map((name) => ({ id: name, command: ["node", tsc, "-p", `packages/${name}`] })),
    declared: {
      trees: declare((name) => ({
        reads: [glob(`packages/${name}/src/**`), `packages/${name}/tsconfig.json`, ...(needsCore(name) ? [glob("packages/core/dist/**")] : [])],
        writes: [tree(`packages/${name}/dist`)]
      })),
      globs: declare((name) => ({
        reads: [glob(`packages/${name}/src/**`), `packages/${name}/tsconfig.json`, ...(needsCore(name) ? [glob("packages/core/dist/**")] : [])],
        writes: [glob(`packages/${name}/dist/**`)]
      })),
      "every file by name": declare((name) => ({
        reads: [...sources(name), ...(needsCore(name) ? outputs("core") : [])],
        writes: outputs(name)
      }))
    }
  }
}

const sourceTree = (count: number) => Object.fromEntries(range(count, (index) => [`src/f${index}.ts`, `export const f${index} = ${index}\n`]))
const anywhere = (steps: ReadonlyArray<CommandStep>) => ({
  globs: new Map(steps.map((step) => [step.id, { reads: [glob("src/**")], writes: [glob("src/**")] }])) as Declarations
})
const agent = (config: Readonly<Record<string, unknown>>): CommandStep => ({
  id: String(config.name),
  command: ["node", agentScript, JSON.stringify(config)]
})

/**
 * Agents told to change the code base, who may touch anything under `src`.
 * Every one edits its own file, and `conflicts` of them first read a file an
 * earlier agent edits.
 */
export const agents = (count: number, conflicts: number, thinkMs: number): Workload => {
  const steps = range(count, (index) => {
    const conflicting = index > 0 && index >= count - conflicts
    return agent({
      name: `agent${index}`,
      list: ["src"],
      read: [`src/f${index + count}.ts`, conflicting ? `src/f${index - 1}.ts` : `src/f${index}.ts`],
      edit: [`src/f${index}.ts`],
      thinkMs
    })
  })
  return { name: `agents, ${conflicts} of ${count} depend on another`, files: sourceTree(count * 2), steps, declared: anywhere(steps) }
}

/** Every agent searches the whole source tree before it edits, so each depends on all before it. */
export const searchers = (count: number, thinkMs: number): Workload => {
  const files = sourceTree(count)
  const steps = range(count, (index) =>
    agent({ name: `agent${index}`, list: ["src"], read: Object.keys(files), edit: [`src/f${index}.ts`], thinkMs }))
  return { name: "agents, all read everything", files, steps, declared: anywhere(steps) }
}

/** Another worst case for guessing: every agent also adds a line to one shared file. */
export const oneFile = (count: number, thinkMs: number): Workload => {
  const steps = range(count, (index) =>
    agent({ name: `agent${index}`, read: [`src/f${index}.ts`, "src/CHANGELOG.md"], append: "src/CHANGELOG.md", thinkMs }))
  return { name: "agents, all append to one file", files: { ...sourceTree(count), "src/CHANGELOG.md": "# log\n" }, steps, declared: anywhere(steps) }
}

/** The worst case for observing: commands so short that starting them is most of the work. */
export const tiny = (count: number): Workload => {
  const steps = range(count, (index): CommandStep => ({ id: `t${index}`, command: ["sh", "-c", `cat in/${index} > out${index}`] }))
  return {
    name: "tiny commands",
    files: Object.fromEntries(range(count, (index) => [`in/${index}`, `${index}\n`])),
    steps,
    declared: {
      "every file by name": new Map(steps.map((step, index) => [step.id, { reads: [`in/${index}`], writes: [`out${index}`] }]))
    }
  }
}
