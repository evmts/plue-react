import { resolve } from "node:path"
import { resolveConfig } from "vite"
import { expect, it } from "vitest"

it("keeps the HTML pages out of the Cloudflare Worker bundle", async () => {
  const root = resolve(import.meta.dirname, "..")
  const worker = { index: resolve(root, "worker/index.ts") }
  const { environments } = await resolveConfig({
    root,
    environments: { ssr: { build: { rolldownOptions: { input: worker } } } },
  }, "build")

  expect(environments.ssr?.build.rolldownOptions.input).toEqual({ index: resolve(root, "worker/index.ts") })
  expect(environments.client?.build.rolldownOptions.input).toEqual({
    index: resolve(root, "index.html"),
    ci: resolve(root, "ci.html"),
    agents: resolve(root, "agents.html"),
    directory: resolve(root, "open-source.html"),
    pricing: resolve(root, "pricing.html"),
  })
})
