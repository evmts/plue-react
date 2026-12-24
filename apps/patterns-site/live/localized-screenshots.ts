import * as Schema from "effect/Schema"
import { researchFlow } from "./research.ts"

const Copy = Schema.String.check(Schema.isMaxLength(160), Schema.isPattern(/\S/))
const Color = Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/))
const Locale = Schema.String.check(Schema.isMaxLength(35), Schema.isPattern(/^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/))
export const Data = Schema.Struct({
  app: Copy, device: Schema.Literals(["iphone", "ipad", "android"]),
  colors: Schema.Struct({ background: Color, accent: Color }),
  locales: Schema.Array(Locale).check(Schema.isMinLength(1), Schema.isMaxLength(6)),
  translations: Schema.Array(Schema.Struct({
    locale: Locale, headline: Copy, caption: Copy,
    screen: Schema.Struct({
      title: Copy, action: Copy,
      rows: Schema.Array(Schema.Struct({ label: Copy, detail: Copy })).check(Schema.isMinLength(1), Schema.isMaxLength(5))
    })
  })).check(Schema.isMaxLength(12))
})
const sizes = { iphone: [1290, 2796], ipad: [2064, 2752], android: [1080, 1920] } as const
const encode = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
  .replaceAll('"', "&quot;").replaceAll("'", "&#39;")
// Escaping already makes these inert. Rejecting them keeps mistakes out of a store listing.
const unsafe = (text: string) => /[<>]|:\/\/|\bwww\.|javascript:|vbscript:|data:[a-z]+\/|&#?\w+;/i.test(text)
const hidden = (text: string) => /[\p{Cc}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069\ufeff\ufffe\uffff]/u.test(text)
const canonical = (locale: string) => {
  try {
    return Intl.getCanonicalLocales(locale)[0] === locale
  } catch {
    return false
  }
}
const rightToLeft = (locale: string) =>
  ["Arab", "Hebr", "Syrc", "Thaa", "Nkoo", "Adlm", "Rohg"].includes(new Intl.Locale(locale).maximize().script ?? "")
// Upper-bound glyph widths in ems, so a line that fits here fits in the system font.
const measure = (text: string) => {
  let ems = 0
  for (const char of text) {
    ems += /[\p{Mn}\p{Cf}]/u.test(char) ? 0 : /\p{Extended_Pictographic}|\p{Regional_Indicator}/u.test(char) && char > "\u00ff" ? 1.4
      : /[ .,:;!'|ijlI]/.test(char) ? 0.36 : /[a-z0-9]/.test(char) ? (/[mw]/.test(char) ? 0.95 : 0.66)
      : /[A-Z]/.test(char) ? (/[MW]/.test(char) ? 1.02 : 0.78)
      : /[\u00c0-\u024f\u0590-\u06ff\u0e00-\u0e7f]/.test(char) ? 0.86 : /[\ufb50-\ufdff]/.test(char) ? 12 : 1.05
  }
  return ems
}
// Break at spaces, and between words in scripts written without spaces.
const pieces = (text: string, locale: string) => text.trim().split(/ +/).flatMap((word, index) => {
  const lead = index ? " " : ""
  if (!/[\p{sc=Han}\p{sc=Hiragana}\p{sc=Katakana}\p{sc=Thai}\p{sc=Lao}\p{sc=Khmer}\p{sc=Myanmar}]/u.test(word)) return [lead + word]
  const parts: string[] = []
  let opening = ""
  for (const { segment, isWordLike } of new Intl.Segmenter(locale, { granularity: "word" }).segment(word)) {
    if (/^[\p{Ps}\p{Pi}]$/u.test(segment)) opening += segment
    else if (isWordLike || !parts.length || opening) {
      parts.push(opening + segment)
      opening = ""
    } else parts.push(parts.pop() + segment)
  }
  if (opening) parts.push(opening)
  return parts.map((part, at) => at ? part : lead + part)
})
const wrap = (text: string, locale: string, ems: number, most: number, balance: boolean) => {
  const parts = pieces(text, locale)
  const fill = (limit: number) => {
    const lines: string[] = []
    let line = ""
    for (const piece of parts) {
      if (!line || measure(line + piece) <= limit) line += piece
      else {
        lines.push(line)
        line = piece.trimStart()
      }
    }
    lines.push(line)
    return lines.length <= most && lines.every(line => measure(line) <= limit) ? lines : undefined
  }
  let best = fill(ems)
  // Narrow centered text while the line count holds, so no word is left alone.
  for (let limit = ems - 0.5; balance && best && best.length > 1 && limit > ems / 2; limit -= 0.5) {
    const next = fill(limit)
    if (next?.length !== best.length) break
    best = next
  }
  return best
}
const luminance = (color: string) => {
  const [r, g, b] = [1, 3, 5].map(at => {
    const value = parseInt(color.slice(at, at + 2), 16) / 255
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
  }) as [number, number, number]
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
// Black or white always reaches at least 4.5:1 against any solid color.
const ink = (color: string) => luminance(color) > 0.179 ? "#000000" : "#ffffff"

type Translation = (typeof Data.Type)["translations"][number]
const render = (data: typeof Data.Type, copy: Translation) => {
  const [width, height] = sizes[data.device]
  const unit = Math.min(width, height / 2) / 100
  const { locale, screen } = copy
  const rtl = rightToLeft(locale)
  const problems: string[] = []
  const px = (units: number) => Math.round(units * unit)
  const across = width / unit
  const card = { x: 10, y: 60, width: across - 20, height: height / unit - 68 }
  const text = (field: string, value: string, size: number, most: number, box: { x: number, y: number, width: number },
    fill: string, weight = 400, middle = false) => {
    const lines = wrap(value, locale, box.width / size, most, middle)
    if (!lines) {
      problems.push(locale + " " + field + " does not fit in " + most + (most > 1 ? " lines" : " line") + "; shorten it")
      return ""
    }
    const x = middle ? box.x + box.width / 2 : rtl ? box.x + box.width : box.x
    return lines.map((line, index) => `<text x="${px(x)}" y="${px(box.y + size * (1 + index * 1.25))}" font-size="${px(size)}" font-weight="${weight}" fill="${fill}" text-anchor="${middle ? "middle" : "start"}">${encode(line)}</text>`).join("")
  }
  const box = (x: number, y: number, w: number, h: number, radius: number, fill: string) =>
    `<rect x="${px(x)}" y="${px(y)}" width="${px(w)}" height="${px(h)}" rx="${px(radius)}" fill="${fill}"/>`
  const pitch = Math.min(24, (card.height - 49) / screen.rows.length)
  const inner = { x: card.x + 6, width: card.width - 12 }
  const front = ink(data.colors.background)
  const body = [
    `<rect width="${width}" height="${height}" fill="${data.colors.background}"/>`,
    text("headline", copy.headline, 7, 3, { x: 6, y: 8, width: across - 12 }, front, 700, true),
    text("caption", copy.caption, 3.8, 3, { x: 8, y: 38, width: across - 16 }, front, 400, true),
    box(card.x, card.y, card.width, card.height, 6, "#ffffff"),
    text("app name", data.app, 3, 1, { ...inner, y: card.y + 6 }, "#595959", 600),
    text("screen title", screen.title, 5.5, 2, { ...inner, y: card.y + 12 }, "#111111", 700),
    ...screen.rows.flatMap((row, index) => {
      const y = card.y + 29 + index * pitch
      const at = { x: inner.x + 4, width: inner.width - 8 }
      const top = y + (pitch - 12) / 2
      return [box(inner.x, y, inner.width, pitch - 2, 3, "#f3f3f5"),
        text("row " + (index + 1) + " label", row.label, 3.8, 1, { ...at, y: top }, "#111111", 600),
        text("row " + (index + 1) + " detail", row.detail, 3, 1, { ...at, y: top + 6 }, "#595959")]
    }),
    box(inner.x, card.y + card.height - 18, inner.width, 12, 6, data.colors.accent),
    text("action", screen.action, 4, 1, { x: inner.x + 4, y: card.y + card.height - 14.6, width: inner.width - 8 },
      ink(data.colors.accent), 700, true)
  ].join("")
  const slug = data.app.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "app"
  return {
    problems,
    file: {
      name: slug + "-" + data.device + "-" + locale + ".svg", locale, width, height,
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" xml:lang="${locale}" direction="${rtl ? "rtl" : "ltr"}" font-family="system-ui, sans-serif"><title>${encode(copy.headline.trim())}</title>${body}</svg>`
    }
  }
}

export function assess(data: typeof Data.Type) {
  const reasons: string[] = []
  const check = (where: string, value: string) => {
    if (unsafe(value)) reasons.push(where + " contains markup or a URL; use plain text")
    if (!/[^\s\p{Cf}\p{Mn}]/u.test(value)) reasons.push(where + " is blank")
    if (hidden(value)) reasons.push(where + " contains control characters")
  }
  check("App name", data.app)
  for (const locale of new Set(data.locales)) {
    if (!canonical(locale)) reasons.push(locale + " is not a canonical locale, such as en-US")
    if (data.locales.filter(item => item === locale).length > 1) reasons.push(locale + " is requested more than once")
    const count = data.translations.filter(copy => copy.locale === locale).length
    if (count !== 1) reasons.push(locale + (count ? " has " + count + " translations; keep one" : " has no translation"))
  }
  const rows = data.translations[0]?.screen.rows.length
  for (const copy of data.translations) {
    const { locale, screen } = copy
    if (!data.locales.includes(locale)) reasons.push(locale + " is translated but not requested")
    if (screen.rows.length !== rows) reasons.push(locale + " has " + screen.rows.length + " rows; every locale needs the same number")
    check(locale + " headline", copy.headline)
    check(locale + " caption", copy.caption)
    check(locale + " screen title", screen.title)
    check(locale + " action", screen.action)
    screen.rows.forEach((row, index) => {
      check(locale + " row " + (index + 1) + " label", row.label)
      check(locale + " row " + (index + 1) + " detail", row.detail)
    })
  }
  // Export every requested locale or none, so a partial set never looks finished.
  const rendered = reasons.length ? [] : data.locales.map(locale =>
    render(data, data.translations.find(copy => copy.locale === locale)!))
  reasons.push(...new Set(rendered.flatMap(item => item.problems)))
  return reasons.length ? { decision: "blocked" as const, reasons, files: [] }
    : { decision: "generated" as const, reasons, files: rendered.map(item => item.file) }
}

export function evaluate(data: typeof Data.Type) {
  const { decision, reasons, files } = assess(data)
  if (decision === "blocked") return ["Blocked · no screenshots generated", ...reasons].join("\n")
  return [
    "Generated " + files.length + (files.length === 1 ? " screenshot" : " screenshots") + " · " + files[0]!.width + "×" + files[0]!.height,
    "Next: save each SVG, check the wording, then export PNG for the store.",
    ...files.flatMap(file => [file.name, file.svg])
  ].join("\n")
}

export const { flow, trigger, layer, run } = researchFlow("localized-screenshots", "Localized app screenshots", Data, evaluate)
export default flow
