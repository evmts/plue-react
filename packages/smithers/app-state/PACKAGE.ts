import { Smithers } from "@smthrs/targets"

/** Plan tree, chat and synchronization model tests, including differential traces. */
const test = Smithers.Vitest({
  tests: [Smithers.glob("test/**/*.test.ts")],
  sources: [Smithers.glob("src/**"), Smithers.glob("test/**"), Smithers.file("package.json")],
  config: Smithers.file("vitest.config.ts"),
  environment: "node",
  passWithNoTests: false,
  cwd: "packages/smithers/app-state"
})

export const Package = Smithers.Package({ targets: { test } })
