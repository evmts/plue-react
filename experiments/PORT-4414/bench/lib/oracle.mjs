/**
 * What a project made for `steps` edits must be once the first `done` landed, each exactly once.
 * Written on plain strings, sharing nothing with the edits the browser runs.
 */
import { project } from "../app/project.ts"

export const expected = (steps, done = steps) => {
  const files = project(steps)
  const edit = (path, change) => files.set(path, change(files.get(path)))
  for (let i = 0; i < done; i++) {
    const kind = i % 5
    if (kind === 0) edit("/repo/CHANGELOG.md", (text) => `${text}- change ${i}\n`)
    if (kind === 0 || kind === 4) edit("/repo/src/todo.ts", (text) => text.split(`TODO(${i})`).join(`DONE(${i})`))
    if (kind === 1) {
      for (let p = 0; p < 4; p++) {
        edit(`/repo/packages/p${p}/package.json`, (text) => text.replace(/"version":(\d+)/, (_, n) => `"version":${+n + 1}`))
      }
    }
    if (kind === 2) {
      files.set(`/repo/src/lib/mod${i}.ts`, files.get(`/repo/src/mod${i}.ts`))
      files.delete(`/repo/src/mod${i}.ts`)
      edit("/repo/src/index.ts", (text) => text.replace(`./mod${i}.ts`, `./lib/mod${i}.ts`))
    }
    if (kind === 3) {
      edit(`/repo/src/a${i}.ts`, (text) => files.get("/repo/LICENSE_HEADER") + text)
      edit("/repo/CHANGELOG.md", (text) => `${text}licensed a${i}\n`)
    }
    if (kind === 4) files.delete(`/repo/src/mod${i}.ts`)
  }
  return files
}

const count = (text, part) => (text ?? "").split(part).length - 1

/** How a finished tree differs from the expected one, in the words a person would use. */
export const judge = (actual, steps, done = steps) => {
  const want = expected(steps, done)
  const wrong = []
  for (const [path, text] of want) {
    if (actual[path] === undefined) wrong.push(`missing ${path}`)
    else if (actual[path] !== text) wrong.push(`different ${path}`)
  }
  for (const path of Object.keys(actual)) if (!want.has(path)) wrong.push(`extra ${path}`)
  let twice = 0
  for (let i = 0; i < steps; i++) {
    if (i % 5 === 0 && count(actual["/repo/CHANGELOG.md"], `- change ${i}\n`) > 1) twice++
    if (i % 5 === 3) {
      if (count(actual["/repo/CHANGELOG.md"], `licensed a${i}\n`) > 1) twice++
      if (count(actual[`/repo/src/a${i}.ts`], "// Licensed") > 1) twice++
    }
  }
  for (let p = 0; p < 4; p++) {
    const path = `/repo/packages/p${p}/package.json`
    const version = (text) => Number(/"version":(\d+)/.exec(text ?? "")?.[1])
    if (version(actual[path]) > version(want.get(path))) twice++
  }
  return { exact: wrong.length === 0, wrong, twice }
}
