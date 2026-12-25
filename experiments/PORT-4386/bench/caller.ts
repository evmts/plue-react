/** One caller as its own process, so it can be killed. Prints what it heard. */
import { type Design } from "./designs.ts"
import { measure } from "./measure.ts"

const [design, port, modelId, id] = process.argv.slice(2)
console.log("PORT 1")
console.log(JSON.stringify(await measure({ design: design as Design, port: Number(port), modelId: modelId!, id: id! })))
