import { issue, open } from "./open.ts"

const [url, path, job] = process.argv.slice(2) as [string, string, string]
const { settler } = await open(url, path)
await settler.run("k", "jira-software", issue(job))
