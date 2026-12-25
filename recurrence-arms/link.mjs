// Lets an unpacked Smithers checkout resolve its workspace packages without a
// full install. Creates links only, inside <checkout>/node_modules.
import * as fs from "node:fs"
import * as path from "node:path"

const root = process.env.SMITHERS_SRC
if (!root) throw new Error("Set SMITHERS_SRC to an unpacked smithers checkout")
const here = path.join(import.meta.dirname, "node_modules")
const target = path.join(root, "node_modules")
fs.mkdirSync(path.join(target, "@smthrs"), { recursive: true })
const link = (from, to) => {
  if (!fs.lstatSync(to, { throwIfNoEntry: false })) fs.symlinkSync(from, to)
}
for (const name of fs.readdirSync(here)) {
  if (!name.startsWith(".") && name !== "@smthrs") link(path.join(here, name), path.join(target, name))
}
const visit = (dir) => {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) visit(full)
    else if (entry.name === "package.json") {
      const name = JSON.parse(fs.readFileSync(full, "utf8")).name ?? ""
      if (/^@smthrs\/[a-z0-9-]+$/.test(name)) link(dir, path.join(target, name))
    }
  }
}
visit(path.join(root, "packages/smithers"))
