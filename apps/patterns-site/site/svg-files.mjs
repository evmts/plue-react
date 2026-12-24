// Previews and saves the SVG files the screenshots program returns as
// alternating name and markup lines. A preview is an image, so markup from a
// Cloud receipt never runs here. A saved file opens as a page, so only the
// elements and attributes the program draws with are offered.
const fileName = /^[a-z0-9-]{1,170}-(?:iphone|ipad|android)-([A-Za-z0-9]+(?:-[A-Za-z0-9]+)*)\.svg$/
const namespace = "http://www.w3.org/2000/svg"
const allowed = {
  svg: ["xmlns", "width", "height", "viewBox", "role", "xml:lang", "direction", "font-family"],
  title: [],
  rect: ["x", "y", "width", "height", "rx", "fill"],
  text: ["x", "y", "font-size", "font-weight", "fill", "text-anchor"]
}

function safe(svg) {
  if (!svg?.startsWith("<svg ") || !svg.endsWith("</svg>")) return false
  const page = new DOMParser().parseFromString(svg, "image/svg+xml")
  const root = page.documentElement
  if (page.childNodes.length !== 1 || root.tagName !== "svg") return false
  return [root, ...root.querySelectorAll("*")].every(element =>
    element.namespaceURI === namespace && Object.hasOwn(allowed, element.tagName) &&
    (element === root || element.tagName !== "svg") &&
    [...element.attributes].every(({ name, value }) => allowed[element.tagName].includes(name) &&
      (name !== "fill" || /^#[0-9a-f]{6}$/i.test(value))) &&
    [...element.childNodes].every(({ nodeType }) => nodeType === Node.ELEMENT_NODE || nodeType === Node.TEXT_NODE))
}

export function svgFiles(result) {
  const lines = result.split("\n"), files = []
  lines.forEach((name, index) => {
    const locale = fileName.exec(name)?.[1], svg = lines[index + 1]
    if (locale && safe(svg)) files.push({ name, locale, svg })
  })
  return files
}

// The readable lines of a result. The thumbnails stand in for the files.
export function svgSummary(result) {
  return result.split("\n").filter(line => !line.startsWith("<svg ") && !fileName.test(line)).join("\n")
}

export function showSvgFiles(container, files) {
  if (!files.length) return
  const urls = files.map(({ svg }) => URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" })))
  const list = document.createElement("div")
  list.className = "svg-files"
  files.forEach(({ name, locale }, index) => {
    const link = document.createElement("a"), image = document.createElement("img")
    link.className = "svg-file"
    link.href = image.src = urls[index]
    link.download = name
    link.title = "Save " + name
    image.alt = ""
    link.append(image, "Save " + locale)
    list.append(link)
  })
  container.replaceChildren(list)
  return () => {
    urls.forEach(url => URL.revokeObjectURL(url))
    container.replaceChildren()
  }
}
