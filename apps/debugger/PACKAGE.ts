import { Smithers } from "@smthrs/targets"

/** Verify the debugger, both MCP transports and the browser on the apps runner. */
const test = Smithers.Vitest({
  tests: [Smithers.glob("test/**/*.test.ts")],
  sources: [Smithers.glob("src/**"), Smithers.glob("test/**"), Smithers.glob("bin/**"), Smithers.file("package.json")],
  config: Smithers.file("vitest.config.ts"),
  environment: "node",
  coverage: false,
  passWithNoTests: false,
  cwd: "apps/debugger"
})

export const Package = Smithers.Package({ targets: { test } })
