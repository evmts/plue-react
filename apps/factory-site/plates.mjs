// One punched card per Apron output. Project a flat 212 × 158 drawing
// onto the same axes for every layer. The caption carries the text alternative.
export const mark = `<svg width="34" height="36" viewBox="0 0 34 36" aria-hidden="true">
<path fill="currentColor" d="m0 24 17 9 17-9v4l-17 8L0 28zm0-7 17 9 17-9v4l-17 9L0 21zm0-7 17 9 17-9v4l-17 9L0 14z"/>
<path fill="var(--signal)" d="m0 8 17-8 17 8-17 8z"/></svg>`

function card(index) {
  const perforations = [6, 152]
    .map((y) =>
      Array.from({ length: 22 }, (_, i) => `<circle cx="${11 + 9 * i}" cy="${y}" r="2.1"/>`).join("")
    )
    .join("")
  const holes = Array.from({ length: 19 }, (_, col) =>
    Array.from({ length: 11 }, (_, row) => {
      const filled = ((index + 5) * (col + 6) ** 2 + row * 23 + col * row * 11) % 31 < 6
      return filled ? `M${18 + col * 10} ${54 + row * 8}h5v6h-5Z` : ""
    }).join("")
  ).join("")
  return `<g class="sheet layer${index}" transform="translate(0 ${index * 47})">
  <g transform="matrix(.88 -.4 .88 .4 7 95)" fill="var(--stock)" stroke="#1e211f" stroke-width="1.35">
    <path transform="translate(-6 6)" d="M0 0H212V158H0Z" fill="#242523"/>
    <path d="M0 0H198L212 14V158H0Z"/>
    <path d="M0 12H210 M0 146H212 M9 48V141H203V48Z M12 19H48V41H12Z M54 19H200V41H54Z" stroke-width=".8" fill="none"/>
    <g fill="#22231f" stroke="none">
      ${perforations}
      <path d="${holes}"/>
      <text x="20" y="36" font-size="17" font-weight="600">0${index + 1}</text>
      <text x="60" y="34" font-size="12" letter-spacing="1.6">APRON / RELAY</text>
      <path d="M167 22h3v16h-3zM172 22h1v16h-1zM176 22h4v16h-4zM182 22h2v16h-2zM187 22h1v16h-1zM190 22h5v16h-5Z"/>
    </g>
  </g></g>`
}

export function plates(files) {
  return `<svg class="plates" viewBox="-6 -6 566 477" aria-hidden="true" fill="none">
  <defs>
    <pattern id="hatching" patternUnits="userSpaceOnUse" width="4" height="4"><path stroke="currentColor" stroke-width=".8" d="M0 4 4 0"/></pattern>
  </defs>
  <path opacity=".5" fill="url(#hatching)" d="m7 396 187-85 139 63-187 85z"/>
  ${files
    .map((_, index) => card(index))
    .reverse()
    .join("")}
  ${files
    .map(
      (file, index) => `<g class="label layer${index}" transform="translate(0 ${index * 47 + 77})">
    <path stroke="currentColor" stroke-width="1" d="M319 0h45"/>
    <circle cx="318" r="4" fill="var(--stock)" stroke="#21231e"/>
    <text fill="currentColor" x="376" y="5" font-size="17">${file}${index ? '<tspan class="swift">.swift</tspan><tspan class="rust">.rs</tspan>' : ".md"}</text>
  </g>`
    )
    .join("")}</svg>`
}
