// Public sites use the same Effect UI server renderer, wordmark and self-hosted fonts.
import { Html, HtmlServer } from "@effect/ui/html"
import { Effect, Schema } from "effect"
import { readFileSync } from "node:fs"
import { join } from "node:path"

export const asset = name => readFileSync(join(import.meta.dirname, name), "utf8").trim()
export const typography = () => "/* " + asset("fonts/OFL.txt") + " */\n" +
  ["Geist", "GeistMono"].map(family => {
    const file = join(import.meta.dirname, "fonts", family + ".woff2")
    return "@font-face{font-family:" + family + ";font-weight:100 900;font-display:swap;src:url(data:font/woff2;base64," +
      readFileSync(file).toString("base64") + ") format('woff2')}"
  }).join("\n")

export async function renderView(name, view) {
  const page = Html.component({ name, model: Schema.Struct({}), message: Schema.Never }).make({
    init: () => ({}),
    update: $ => $.model,
    view
  })
  const { html } = await Effect.runPromise(HtmlServer.renderToHtml(page, {}, { static: true }))
  if (!html.includes("<main")) throw new Error("Failed to render " + name)
  return html
}
