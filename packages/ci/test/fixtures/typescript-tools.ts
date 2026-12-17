import { Smithers as S } from "@smthrs/targets"

const pnpmInstall = S.Pnpm.Install()
const test = S.Vitest({
  tests: [S.glob("test/**/*.test.ts")],
  units: "file"
}).provide(pnpmInstall)

export const Package = S.Package({ targets: { pnpmInstall, test } })
