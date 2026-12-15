import { Smithers as S } from "@smthrs/targets"

const deps = S.Pnpm.Install()
const src = S.Filegroup({ srcs: S.glob(["src/**/*.ts", "!src/__tests__/**"]) })

const build = (format: string) =>
  S.Pnpm.Build({
    script: `build:${format}`,
    data: [
      deps, src, S.file("tsconfig.base.json"), S.file(`tsconfig.${format}.json`),
      ...(format === "types" ? [] : [S.file(`package.${format}.json`)])
    ],
    outDirs: [`lib.${format}`]
  })

const esm = build("esm")
const cjs = build("cjs")
const types = build("types")
const whatsabi = S.Pnpm.Pack({
  data: [esm, cjs, types, S.glob(["src/**", "examples/**", "*config.*", "README.md", "LICENSE"])]
})

const offline = S.Vitest({
  deps: [deps],
  env: { SKIP_CACHED: "1" }
})

export const Package = S.Package({ targets: { deps, esm, cjs, types, whatsabi, offline } })
