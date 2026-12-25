/**
 * What a killed browser really left on disk. Kills it at a seeded random
 * moment, and before anything opens the profile again reads the engine's
 * database with Node's own SQLite: it must be sound, and its files must be
 * exactly the project after the edits that committed, never part of one.
 *
 *   ARMS=workspace node bench/audit.mjs [kills]
 */
import { prng } from "./app/project.ts"
import { finish, openArm, reached, record, rows, start, wait } from "./lib/arms.mjs"
import { openEngine, treeOf } from "./lib/audit.mjs"
import { judge } from "./lib/oracle.mjs"
import { kill, launch, profile } from "./lib/serve.mjs"

const kills = Number(process.argv[2] ?? 20)
const steps = 10
const next = prng(77)
for (let i = 0; i < kills; i++) {
  const directory = profile("audit")
  const context = await launch(directory)
  const page = await openArm(context, "workspace", { steps, trial: "audit" })
  await reached(page)
  await start(page, steps)
  const killedIn = next() % steps
  await reached(page, "start", killedIn)
  await wait(next() % 120)
  await kill(context)
  const db = await openEngine(directory)
  const committed = db.prepare("SELECT count(*) AS n FROM workspace_commits WHERE label = 'files'").get().n
  const files = treeOf(db)
  const [path, text] = Object.entries(files).at(-1)
  record({
    killedIn,
    committed,
    sound: Object.values(db.prepare("PRAGMA integrity_check").get())[0] === "ok",
    ...judge(files, steps, committed),
    // Negative controls: neither one edit fewer nor one byte more may pass.
    noticesOneFewer: committed === 0 || !judge(files, steps, committed - 1).exact,
    noticesOneByte: !judge({ ...files, [path]: `${text}x` }, steps, committed).exact
  })
  db.close()
}
finish("audit.json", { steps }, {
  workspace: {
    kills,
    sound: rows.filter((row) => row.sound).length,
    exactlyTheCommittedEdits: rows.filter((row) => row.exact).length,
    controlsCaught: rows.filter((row) => row.noticesOneFewer && row.noticesOneByte).length,
    committedEdits: [Math.min(...rows.map((row) => row.committed)), Math.max(...rows.map((row) => row.committed))]
  }
})
