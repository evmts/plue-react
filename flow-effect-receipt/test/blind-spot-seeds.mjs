import { writeFile } from "node:fs/promises"

// Writes a file beside the observed folder instead of inside it.
export const seeds = { outside: { write: ({ at }) => writeFile(`${at("").replace(/\/$/, "")}-outside.txt`, "unseen") } }
