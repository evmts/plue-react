import { existsSync, readFileSync } from "node:fs"
import react from "@vitejs/plugin-react"
import vibelang from "vibelang-vite"
import { defineConfig, type Plugin } from "vite"
import { copy } from "./src/copy.ts"

/** Fills index.html in from src/copy.ts, which holds every string the page shows. */
const html: Plugin = {
  name: "agent-site:copy",
  transformIndexHtml: (source) =>
    Object.entries({
      "%copy.title%": copy.title,
      "%copy.page.description%": copy.page.description,
      "%copy.page.noscript%": copy.page.noscript
    }).reduce((text, [slot, words]) => {
      if (!text.includes(slot)) throw new Error(`index.html has no ${slot}`)
      return text.replaceAll(slot, words.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("\"", "&quot;"))
    }, source)
}

const INJECT = /export function useInjectUiCss\(\): void \{[\s\S]*?\n\}/

/**
 * `@smthrs/ui` components write their style sheet into the page when they mount. This site's `style-src 'self'` refuses
 * that, so the sheet is `@smthrs/ui/design.css` and src/styles/page.css instead, and the 277 kB of CSS text they would
 * write leaves the bundle.
 */
const uiStyles: Plugin = {
  name: "agent-site:ui-styles",
  enforce: "pre",
  transform: {
    filter: { id: /\/packages\/smithers\/ui\/src\/styles\.tsx$/ },
    handler(source) {
      if (!INJECT.test(source)) this.error("useInjectUiCss changed: check that @smthrs/ui still writes no style element here")
      return { code: source.replace(INJECT, "export function useInjectUiCss(): void {}"), map: null }
    }
  }
}

const FONTS = new URL("../../packages/ci/scripts/site/fonts/", import.meta.url)

/**
 * Ships the maintained Paper faces with their license. A checkout without the font files builds with the system's faces
 * instead of links that lead nowhere.
 */
const fonts: Plugin = {
  name: "agent-site:fonts",
  enforce: "pre",
  load: {
    filter: { id: /\/src\/styles\/fonts\.css$/ },
    handler() {
      if (existsSync(new URL("Geist.woff2", FONTS)) && existsSync(new URL("GeistMono.woff2", FONTS))) return null
      this.warn("packages/ci/scripts/site/fonts has no .woff2 files: building with system fonts")
      return "/* No font files in this checkout. */"
    }
  },
  generateBundle(_, bundle) {
    if (Object.keys(bundle).some((name) => name.endsWith(".woff2"))) {
      this.emitFile({ type: "asset", name: "OFL.txt", source: readFileSync(new URL("OFL.txt", FONTS)) })
    }
  }
}

/**
 * Fetches what a run needs and the page alone doesn't, once the page is idle: the demo's worker, its WebAssembly and the
 * face for code. A run then starts at once and asks for nothing more, even when the visitor has gone offline.
 */
const warmRun: Plugin = {
  name: "agent-site:warm-run",
  transformIndexHtml: {
    order: "post",
    handler: (_, { bundle }) =>
      Object.keys(bundle ?? {}).filter((name) => /\.worker-[\w-]+\.js$|\.wasm$|\/GeistMono-[\w-]+\.woff2$/.test(name)).map((name) => ({
        tag: "link",
        // A browser asks for a font as another origin would, and reuses only what was fetched the same way.
        attrs: { rel: "prefetch", href: `/${name}`, ...(name.endsWith(".woff2") ? { as: "font", crossorigin: true } : {}) },
        injectTo: "head"
      }))
  }
}

export default defineConfig({
  plugins: [vibelang(), uiStyles, fonts, react(), html, warmRun],
  // The demo's worker is a module that imports packages, some of them in VibeLang. A build gives it only these plugins.
  worker: { format: "es", plugins: () => [vibelang()] },
  // Without the worker here, the first demo run of a cold dev server finds new packages and reloads the page under itself.
  optimizeDeps: { entries: ["index.html", "src/demo/demo.worker.ts"] },
  build: {
    target: "es2022",
    sourcemap: true,
    // The CSP allows a font only as a file from this site, never as a data: URL.
    assetsInlineLimit: 0
  }
})
