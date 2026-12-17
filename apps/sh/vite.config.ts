import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { CLOUD_FORK_INSTANCE, COMPUTE_PACKS, cloudForkChargeMicroUsd } from "@smthrs/mvp/contracts/billing"
import { money, quote, sessionMinutes } from "./src/ui/CloudPricing.ts"
import vibelang from "vibelang-vite"
import { defineConfig } from "vite"

export default defineConfig({
  plugins: [
    vibelang(),
    {
      name: "cloud-pricing",
      // Publish a useful page even for crawlers and browsers without JavaScript.
      transformIndexHtml(html, context) {
        if (!context.filename.endsWith("/pricing.html")) return html
        const [short, long] = sessionMinutes
        const { vcpu, memoryMib, diskMb } = CLOUD_FORK_INSTANCE
        const values: Record<string, string | number> = {
          mark: readFileSync(resolve(import.meta.dirname, "../../packages/ci/scripts/site/mark.svg"), "utf8"),
          hour: money(cloudForkChargeMicroUsd(3600)),
          minute: money(cloudForkChargeMicroUsd(60)),
          machine: `${vcpu} vCPUs · ${memoryMib / 1024} GiB RAM · ${diskMb / 1000} GB disk`,
          minimum: money(Math.min(...COMPUTE_PACKS.map(pack => pack.amountMicroUsd))),
          packs: new Intl.ListFormat("en", { type: "disjunction" }).format(COMPUTE_PACKS.map(pack => pack.label)),
          short, long, longHold: quote(long, 0).held, ...quote(short, 10),
        }
        return html.replace(/\{\{(\w+)\}\}/g, (_, key: string) => {
          if (!Object.hasOwn(values, key)) throw new Error("Unknown price field " + key)
          return String(values[key])
        })
      },
    },
  ],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: process.env.SMITHERS_SH_API ?? "http://127.0.0.1:8787",
        changeOrigin: true,
        ws: true,
      },
      "/auth": {
        target: process.env.SMITHERS_SH_API ?? "http://127.0.0.1:8787",
        changeOrigin: true,
      },
    },
  },
  build: {
    rolldownOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        pricing: resolve(import.meta.dirname, "pricing.html"),
      },
    },
    target: "es2022",
    sourcemap: true,
  },
})
