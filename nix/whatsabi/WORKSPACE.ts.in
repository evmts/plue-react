import { Smithers as S } from "@smthrs/targets"

const manifest = S.file("//package.json")
export const Workspace = S.Workspace("whatsabi", {
  repository: "git+https://github.com/shazow/whatsabi.git",
  cache: S.Cache({ directory: ".flows" }),
  runtime: S.Runtime.Node({ version: ">=20.19.0" }),
  packageManager: S.PackageManager.Pnpm({ manifest, lockfile: S.file("//pnpm-lock.yaml") }),
  nodeModules: S.Npm.NodeModules({ packageJson: manifest }),
  host: S.Host({ bins: [] })
})
