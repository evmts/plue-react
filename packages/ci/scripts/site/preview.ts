// The release being built may not be published. Use the verified public
// installation pin for the static site and the dynamic status Worker alike.
import project from "../../../../apps/site/src/data/project.json" with { type: "json" }

// Validate when a caller asks for the pin. A malformed pin must not stop the
// observer from checking other services or delivering existing alerts.
export function previewRelease() {
  const version = project.install.cli.match(/^npm install -g @smthrs\/cli@(\d+\.\d+\.\d+(?:-rc\.\d+)?)$/)?.[1]
  if (!version) throw new Error("Expected a pinned public CLI version")
  return { version, command: "npx --yes smithers-ci@" + version + " --commits 10 --json" }
}
