/** Install the local collector independently of the workspace's source loaders. */
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"

const version = "1.0.0-rc.29"
const packages = ["app-core", "flow", "flows", "platform-node", "plan", "build-cli", "targets"].map(
  (name) => "@smthrs/" + name + "@" + version
)
const destination = process.argv[2]
if (!destination || Number(process.versions.node.split(".")[0]) < 24)
  throw new Error("Use Node 24+ and choose a new installation directory")
const install = resolve(destination)
mkdirSync(install, { mode: 0o700 })
const paths = [
  ".smithers/flows/factory",
  "apps/mvp/scripts/factory",
  "apps/mvp/plugins/factory/src/production",
  "packages/ci/scripts/site/mark.svg",
  "packages/ci/scripts/site/fonts/Geist.woff2",
  "packages/ci/scripts/site/fonts/GeistMono.woff2",
  "apps/site/public/favicon.svg"
]
for (const path of paths)
  cpSync(new URL("../../../../" + path, import.meta.url), join(install, path), { recursive: true })
writeFileSync(
  join(install, "package.json"),
  JSON.stringify({ name: "smithers-factory-host", private: true, type: "module" })
)
writeFileSync(join(install, "factory.mjs"), 'import "./apps/mvp/scripts/factory/main.mjs"\n')
execFileSync(
  "npm",
  [
    "install",
    "--prefix",
    install,
    "--save-exact",
    "--ignore-scripts",
    "--no-audit",
    "--no-fund",
    ...packages,
    "effect@4.1.1",
    "@iconify-json/lucide@1.2.168"
  ],
  { cwd: install, stdio: "inherit" }
)
console.log("Installed", join(install, "factory.mjs"))
