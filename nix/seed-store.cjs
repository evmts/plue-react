// pnpm 11 store v11. The archive paths are Nix fixed outputs. Match on
// the integrity pnpm calculated while importing, never on the filename.
const { execFileSync } = require("node:child_process")
const { DatabaseSync } = require("node:sqlite")
const registry = require(process.argv[2])
const files = Object.values(registry).map(({ path }) => "file:" + path)
if (files.length) {
  const store = process.env.store
  for (let i = 0; i < files.length; i += 400) {
    execFileSync("pnpm", ["store", "add", "--store-dir", store, ...files.slice(i, i + 400)], {
      stdio: ["ignore", "ignore", "inherit"]
    })
  }
  const db = new DatabaseSync(store + "/v11/index.db")
  const aliases = db.prepare("INSERT INTO package_index SELECT ?, data FROM package_index WHERE key = ?")
  const byHash = new Map(
    db
      .prepare("SELECT key FROM package_index")
      .all()
      .map(({ key }) => [key.split("\t")[0], key])
  )
  db.exec("BEGIN")
  for (const [name, { hash }] of Object.entries(registry)) {
    const original = byHash.get(hash)
    if (!original) throw Error("Missing verified archive for " + name)
    aliases.run(hash + "\t" + name, original)
  }
  db.exec("COMMIT")
  db.close()
}
