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

const offline = S.Shell.Test({
  shell: `node --input-type=module -e '
    import { readFileSync } from "node:fs"
    const profile = JSON.parse(readFileSync(".smithers/affected.json", "utf8"))
    Object.assign(process.env, profile.env)
    const { createVitest } = await import("vitest/node")
    const ctx = await createVitest("test", {
      dir: "src/__tests__", watch: false, threads: false, cache: false, config: false,
      testTimeout: profile.testTimeout, testNamePattern: new RegExp(profile.testNamePattern)
    })
    try { await ctx.start() } finally { await ctx.close() }
  '`,
  data: [
    deps, S.file(".smithers/affected.json"), S.nodeModules("."), S.file("package.json"), S.file("pnpm-workspace.yaml"),
    S.glob(["src/**", "tsconfig*.json", "vite.config.ts"])
  ]
})

export const Package = S.Package({ targets: { deps, esm, cjs, types, whatsabi, offline } })
