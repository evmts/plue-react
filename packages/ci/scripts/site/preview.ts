// The release being built may not be published. Use the verified public
// installation pin for the static site and the dynamic status Worker alike.
import project from "../../../../apps/site/src/data/project.json" with { type: "json" }

const pin = project.install.cli.match(/^npm install -g @smthrs\/cli@(\d+\.\d+\.\d+(?:-rc\.\d+)?)$/)?.[1]
if (!pin) throw new Error("Expected a pinned public CLI version")

export const previewCommand = "npx --yes smithers-ci@" + pin + " --commits 10 --json"
