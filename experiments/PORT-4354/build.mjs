// Writes the page as one file that opens from disk with no network.
//   node build.mjs <out.html> [run.json]
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, resolve } from "node:path"
import { Script } from "node:vm"

const read = name => readFileSync(new URL("src/" + name, import.meta.url), "utf8")
// The modules share no names, so they can share one scope. The parser below refuses if that stops being true.
export function page(example) {
  const code = ["forecast.mjs", "journal.mjs", "layout.mjs", "app.mjs"].map(name =>
    read(name).replace(/^import .*\n/gm, "").replace(/^export (?=const|function|async)/gm, "")).join("\n")
  const script = `(() => {\n"use strict"\n${code}\n})()`
  new Script(script)
  const data = example ? `<script id="example" type="application/json">${JSON.stringify(example).replaceAll("<", "\\u003c")}</script>` : ""
  return read("page.html").replace("<!--example-->", () => data).replace("/*app*/", () => script.replaceAll("</script", "<\\/script"))
}

if (process.argv[1] === import.meta.filename) {
  const [out, run] = process.argv.slice(2)
  if (!out) throw new Error("Name the file to write.")
  mkdirSync(dirname(resolve(out)), { recursive: true })
  writeFileSync(out, page(run && JSON.parse(readFileSync(run, "utf8"))))
}
