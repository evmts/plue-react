/** Scores the session files people saved: `node scripts/score-sessions.mjs sessions/*.json` */
import { readFileSync } from "node:fs"
import { decide } from "../src/study.mjs"

console.log(JSON.stringify(decide(process.argv.slice(2).map((file) => JSON.parse(readFileSync(file, "utf8")))), null, 1))
