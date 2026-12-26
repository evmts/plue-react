// Isometric plates, each built on the same 120 × 108 grid.
const path = (d, f = "none", w = 1.45, s = "#282540") =>
  '<path d="' + d + '" fill="' + f + '" stroke="' + s + '" stroke-width="' + w + '"/>'
const rep = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("")
const palette = [
  ["#fffef4", "#e1dfd1", "#c5c6b9"],
  ["#fff194", "#ffd735", "#f4a638"],
  ["#e1dffe", "#aaa0ef", "#8273c7"],
  ["#ffe4a3", "#ffd077", "#d89149"],
  ["#777493", "#494767", "#302f4e"]
]
const slab = (x, y, w, h, i, ratio = 0.49) => {
  const d = w * ratio,
    [top, l, r] = palette[i]
  return (
    path(`M${x - w} ${y}l${w} ${d}v${h}l-${w} -${d}Z`, l) +
    path(`M${x + w} ${y}l-${w} ${d}v${h}l${w} -${d}Z`, r) +
    path(`M${x} ${y - d}l${w} ${d} -${w} ${d} -${w} -${d}Z`, top)
  )
}
const iso = (x, y, a, b, h, p) => {
  const [t, l, r] = palette[p]
  return (
    path(`M${x} ${y}l${a} ${a / 2}v${h}l-${a} -${a / 2}Z`, l) +
    path(`M${x + a} ${y + a / 2}l${b} -${b / 2}v${h}l-${b} ${b / 2}Z`, r) +
    path(`M${x} ${y}l${b} -${b / 2} ${a} ${a / 2} -${b} ${b / 2}Z`, t)
  )
}
const spec = () =>
  rep(3, (i) => iso(14, 62 - i * 10, 53, 39, 4, i === 1 ? 1 : 0)) +
  iso(14, 31, 53, 39, 5, 0) +
  path("M28 32l10 -5 6 3 -10 5Z", "#318b73", 1) +
  path("M43 25l7 -3 5 2.5 -7 3Z", "#318b73", 1) +
  rep(5, (i) =>
    path(
      "M" + (40 + i * 5.7) + " " + (38 + i * 2.85) + " l" + (i === 4 ? "13 -6.5" : "23 -11.5"),
      "none",
      1.4,
      "#657672"
    )
  ) +
  path("M27 15l10 5 12 -6 M38 18L50 12Q55 10 58 13Q61 16 56 18L38 27Q32 30 29 26Q27 23 31 21L46 13.5", "none", 2.3)
const factory = () =>
  slab(60, 70, 48, 6, 4, 0.47) +
  iso(37, 36, 40, 23, 27, 1) +
  iso(62, 14, 10, 9, 33, 0) +
  iso(61, 12, 12, 11, 5, 1) +
  iso(78, 22, 10, 9, 26, 0) +
  iso(77, 20, 12, 11, 5, 1) +
  iso(15, 47, 45, 41, 26, 1) +
  rep(3, (i) => {
    const x = 15 + 15 * i,
      y = 47 + i * 7.5
    return (
      path(`M${x} ${y}v-13l15 20.5Z`, "#ffd35b") +
      path(`M${x} ${y - 13}l41 -20.5 15 20.5 -41 20.5Z`, "#fff1ac") +
      path(`M${x + 4} ${y - 11.5}l37 -18.5`, "none", 1, "#d79549")
    )
  }) +
  rep(5, (i) => path(`M${20 + i * 7.5} ${53 + i * 3.75}l4.8 2.4v8l-4.8 -2.4Z`, "#403a62", 1)) +
  rep(6, (i) => path(`M${65 + i * 5.7} ${71 - i * 2.85}l3.6 -1.8v6l-3.6 1.8Z`, "#403a62", 0.8)) +
  path("M72 90v-11l17 -8.5v11Z", "#203e37") +
  rep(3, (i) => path(`M74 ${80 + i * 2.8}l13 -6.5`, "none", 0.8, "#addec8")) +
  path("M15 68l45 22.5M15 71l45 22.5", "none", 1)
const build = () =>
  slab(60, 70, 44, 8, 2) +
  slab(60, 50, 44, 8, 0) +
  slab(60, 30, 44, 8, 2) +
  rep(3, (i) => path(`M22 ${38 + i * 20}l5 2.5m3 1.5l3 1.5`, "none", 1.6)) +
  path("M50 24l-12 1 2 6m19 6 12 -1 -2 -6m-19 3 12 -9", "none", 2.4, "#324e73") +
  rep(3, (i) => path(`M95 ${38 + i * 20}l4 -2`, "none", 2))
const verify = () =>
  slab(60, 76, 39, 6, 0) +
  slab(60, 72, 34, 4, 1) +
  path("M60 9Q74 18 93 17L100 21L98 45Q96 69 68 86L60 82L34 25Z", "#399b7e") +
  path("M60 9Q49 21 28 25L29 47Q30 72 60 82Q90 61 92 38L93 17Q74 18 60 9Z", "#adedd3") +
  path("M60 16Q49 26 35 29L36 46Q37 65 60 75Q84 57 85 39L86 24Q71 24 60 16Z", "#54be99") +
  path("M44 47l6 -7 7 7 15 -20 6 5 -21 28Z", "#fffef9", 1.7)
const repo = () =>
  slab(60, 34, 44, 41, 4, 0.5) +
  path("M16 48l44 22 44 -22", "none", 1.6) +
  iso(15, 31, 45, 45, 10, 0) +
  path("M45 28l26 -13 8 4 -26 13Z", "#46625b") +
  path("M69 67l25 -12v14L69 81Z", "#bef4df") +
  path("M75 71l13 -6", "none", 1.6) +
  path("M30 58v14l13 6V68m0 10v4", "none", 2.3, "#ceebdf") +
  [
    [30, 58],
    [43, 68],
    [43, 82]
  ]
    .map(([x, y]) => `<circle cx="${x}" cy="${y}" r="3.1" fill="#b9f0d7" stroke="#314940" stroke-width="1.1"/>`)
    .join("")
export function art(i) {
  return (
    '<svg class="art" viewBox="0 0 120 108" aria-hidden="true" stroke-linejoin="round" stroke-linecap="round"><path d="M10 75L57 53L114 75L64 102Z" fill="#40635b" opacity=".105"/>' +
    [spec, factory, build, verify, repo][i]() +
    "</svg>"
  )
}

// The punched cards carry the Factory motif from the build plates into the skyline.
const card = (x, y, angle, scale) => `
  <g transform="translate(${x} ${y}) rotate(${angle}) scale(${scale})">
    <path fill="#fffbed" d="M0 0h22l5 5v14H0Z"/>
    <path stroke="#77729b" d="M5 5h9M5 9h16"/>
    <path stroke="#333052" stroke-width="2.5" d="M5 14h1m4 0h1m4 0h1m4 0h1"/>
  </g>`
const tower = (x, y, scale) => `
  <g transform="translate(${x} ${y}) scale(${scale})">
    <path fill="#c5b0e4" d="M-23 0C-17 30-20 59-38 101H38C22 65 17 30 23 0Z"/>
    <path fill="#f4d7d3" stroke="none" d="M-22 2Q-18 52-35 99H2Q14 55 8 3Z"/>
    <path fill="#fff0cb" stroke="none" d="M-15 4Q-11 50-26 96H-19Q-6 51-9 4Z"/>
    <path fill="#8a79b8" stroke="none" d="M21 7Q18 50 35 99H22Q14 53 17 7Z"/>
    <path d="M-20 26q20 5 40 0M-24 62q24 6 48 0" fill="none" stroke="#74609c" stroke-width="1"/>
    <path fill="#a79bdf" d="M-25 0q25 5 50 0v6q-25 6-50 0Z"/>
    <ellipse rx="25" ry="3" fill="#504774"/>
  </g>`
const bush = (x, y, scale) => `
  <g transform="translate(${x} ${y}) scale(${scale})">
    <path fill="var(--leaves)" d="M0 32Q-4 14 9 15C7 8 15 3 21 8C25-6 46-3 45 11C52 7 62 11 60 20Q72 16 76 32Z"/>
    <path fill="var(--leaf-light)" stroke="none" d="M13 13Q16 7 22 11C29-4 43 2 42 11Q33 6 29 16Q20 11 13 13"/>
    <path d="M19 23q0-5 6-4m13 0q3-5 7-1" fill="none" stroke-width="1.2"/>
  </g>`

// From distant hills to the foreground, paint a single continuous landscape.
// The sign uses the same drawing as the application icon.
const stack = (x, y, scale) => `
  <g transform="translate(${x} ${y}) scale(${scale})">
    <path fill="#ff7051" d="M-7 0H7L11 108H-11Z"/>
    ${rep(3, (i) => `<path fill="#fff5da" d="M${-7.5 - i} ${13 + 28 * i}h${15 + i * 2}l.5 13h-${16 + i * 2}Z"/>`)}
    <path stroke="none" opacity=".26" fill="#39225e" d="M2 0h4l4 107H5Z"/>
    <path fill="#ffce57" d="M-10-2h20v6h-20Z"/>
  </g>`
const pine = (x, y, scale) => `
  <g transform="translate(${x} ${y}) scale(${scale})" stroke-width="1.45">
    <path fill="var(--leaves)" d="M0 0q-6 16-13 23l6-2-10 17 7-2-12 20 42-2-11-17 7 2L6 21l6 2Z"/>
    <path fill="var(--evergreen)" stroke="none" d="M0 4l10 17-6-2 10 18-8-3 12 19-34 1 14-6L0 33l5 3-5-13 4 2Z"/>
    <path d="M0 39v25m-5-21 5 4 6-5"/>
  </g>`
const pole = (x, y, scale) => `
  <g transform="translate(${x} ${y}) rotate(4) scale(${scale})">
    <path fill="#905768" d="M-1-6h3l1 84h-6Z"/>
    <path d="M-14 0h28m-26 8H9m-19-12v4M9-4v4m-9 16L11 1M0 16-10 1" stroke-width="2.2"/>
  </g>`

function sky() {
  return `<g stroke="none">
    <g fill="#fff6b5" class="sun">
      <circle cx="438" cy="72" r="64" opacity=".15"/>
      <circle cx="438" cy="72" r="49" opacity=".24"/>
      <circle cx="438" cy="72" r="34"/>
      ${rep(13, (i) => `<path transform="rotate(${i * 15 - 90} 438 72)" d="M436 29h4l-1-16-2 1Z"/>`)}
    </g>
    <g fill="#fffacc" class="stars">
      <path d="M449 39a32 32 0 1 0 19 45 30 30 0 0 1-19-45Z"/>
      ${[
        [91, 50],
        [215, 88],
        [309, 37],
        [392, 59],
        [377, 19],
        [489, 35],
        [159, 21],
        [237, 58],
        [100, 113],
        [130, 80]
      ]
        .map(
          ([x, y], i) =>
            `<path transform="translate(${x} ${y}) scale(${i % 2 ? 0.5 : 1})" d="M0-7Q1 0 6 0Q1 1 0 7Q-1 1-6 0Q-1 0 0-7Z"/>`
        )
        .join("")}
    </g>
    <path fill="var(--cloud-shade)" d="M21 78q4-14 30-15q3-19 25-16q12-24 44-9q22-11 32 12q25-3 28 12q37-3 41 12q-48 10-200 4ZM362 98q9-13 28-11q13-21 32-13q8-14 24-8q9-29 34-20q9-22 47-19v70Z"/>
    <path fill="var(--cloud)" d="M21 74q2-12 27-15q8-21 27-15q21-29 46-10q23-9 30 12q27-2 28 15q24-4 41 12q-29-1-45-4q-13 2-23-7q-19 6-31-7q-8 12-26 7q-9 16-74 12ZM359 95q9-11 28-11q15-20 35-13q8-13 22-9q12-31 38-20q13-25 43-19v43q-21 18-41 3q-9 17-27 11q-25 17-98 15Z"/>
    <path fill="var(--cloud)" d="M178 97q5-5 25-5t30 5ZM101 24q15-5 22-2q9-12 21 0q17-1 23 2Z"/>
    <path fill="var(--ridge)" d="M-20 179q85-30 126-61l11 2 31-17 46 21q80-52 136 1l53-24 20 2 57-21 16 5 39-14v150H-20Z"/>
    <path fill="var(--hill)" d="M-20 152q94-53 202-4q92-16 204-1q55-38 133-44v124H-20Z"/>
    <path fill="var(--field)" d="M-22 187q120-77 243-25q160 41 309-42v112H-22Z"/>
    <path fill="var(--hill)" d="M-22 170c145-52 172 16 303-4v60H-22Z"/>
    <path fill="var(--pond)" d="M-10 178q96 13 246-1l88 8-96 44H-10Z"/>
    <path d="M70 191h48m17-4h-25m48 10h37m-71 8h40m-10-14h16" stroke="var(--cloud)" stroke-width="2"/>
  </g>
  <path class="birds" d="M155 89q6-3 10 3q3-7 9-7m2-9q4-2 7 2q0-5 5-5m-55 19q4-2 7 2q0-5 5-5" stroke-width="1.6"/>`
}

function workshop() {
  return `<g class="plant">
    <path fill="#86729f" d="M272 157v-39l27-21 21 19 24-27 31 24 28-18 24 22v60H272Z"/>
    <path fill="#ef8559" d="M185 187v-52l35-25v20l40-27v19l41-28 53 27v70Z"/>
    <path fill="#ffce50" d="M185 187v-52l35-25v20l40-27v19l41-28v94Z"/>
    <path fill="#f79843" d="M185 169h116v16H185Z"/>
    <path fill="#ffe28b" d="M185 129l36-23v7l-36 24Zm36-5 40-26v7l-40 26Zm40-7 40-27v7l-40 27Z"/>
    <path fill="#976488" d="m301 90 40 7 31 26-30 7-41-33Z"/>
    <path fill="var(--glass)" d="M193 144h99v15h-99Z"/>
    <path d="M195 155l10-9m29 10 11-10m26 10 10-10" stroke="#fff" opacity=".7" stroke-width="3"/>
    ${rep(7, (i) => `<path d="M${205 + i * 13} 145v13"/>`)}
    <path d="M186 165h113m-102-37h6m45-10h5m22 16h7" stroke="#995444" stroke-width="1.4"/>
    <path fill="#8781bb" d="M368 104h12q17 0 17 17v29h-9v-26q0-10-8-10h-12Z"/>
    <path fill="#ff9c5b" d="M359 119l64 6 26 17v45h-86Z"/>
    <path fill="#ff805e" d="M393 141h58v47h-58Z"/>
    <path fill="var(--glass)" d="M398 150h46v16h-46Z"/>
    <path d="M408 151v15m12-15v15m12-15v15"/>
    <path fill="#fff2bb" d="M393 136h61v6h-61Z"/>
    <path fill="#b76564" d="M296 127l63-12 34 21v53H296Z"/>
    <path fill="#ffad60" d="M296 127l63-12v74h-63Z"/>
    <path fill="var(--glass)" d="M305 135l46-8v15l-46 7Z"/>
    <path d="M316 134v13m12-15v13m12-17v15"/>
    <path fill="#54456b" d="M309 187v-28l38-5v34Z"/>
    <path stroke="#ffc866" d="m314 165 28-3m-28 8 28-3m-28 8 28-3"/>
    <path fill="#ffe59b" d="M289 122l71-13 37 22v8l-38-21-70 13Z"/>
    <path d="M320 115V89l33 20V83l-33 30" stroke-width="3"/>
    <g transform="translate(337 76)">
      <circle fill="#d37552" cx="3" cy="3" r="33"/>
      <circle fill="#fff6d8" r="33"/>
      <circle stroke="#ea9963" r="29" stroke-width="1.5"/>
      <image href="/icon.svg" x="-24" y="-24" width="48" height="48"/>
    </g>
  </g>`
}

export function skyline() {
  return `<svg class="skyline" viewBox="0 0 510 222" fill="none" aria-hidden="true" stroke="#2b2546" stroke-width="1.85" stroke-linejoin="round" stroke-linecap="round">
    ${sky()}
    ${pine(150, 129, 0.68)}${pine(167, 118, 0.91)}${pine(456, 107, 1.18)}${pine(481, 91, 1.6)}
    <path d="M-15 128q78 47 146 0q47 32 100 15M-5 137q66 47 136-3q42 31 101 17M423 130q18 14 71-4l33 4" stroke-width="1.4"/>
    ${pole(131, 127, 0.83)}${pole(493, 122, 1)}
    <g class="puffs" stroke="none" fill="var(--cloud)">
      <path d="M222 59q-16-4-4-16q-5-17 14-15q5-15 20-11q13-21 37-10q16-10 26 0q21 1 21 10q-5 11-25 7q-6 9-21 6q-2 9-19 5q-8 11-21 10q-1 16-28 14Z"/>
      <path d="M266 73q-5-10 3-11q2-12 14-8q6-14 18-6q9-9 22-3q-1 9-14 9q-3 7-17 6q-1 14-26 13Z"/>
      <path d="M401 51q-5-8 3-11q3-8 8-6q7-11 15-5q7 1 5 5q-5 6-12 5q-2 4-6 3q-1 10-13 9Z"/>
    </g>
    ${tower(226, 56, 0.89)}${tower(271, 73, 0.73)}
    ${stack(378, 36, 0.88)}${stack(405, 55, 0.8)}
    <path stroke="none" fill="var(--cloud)" d="M373 31q-5-9 4-12q4-8 12-5q10-11 18-3q9 10-10 11q-3 5-10 5q-2 5-14 4Z"/>
    ${workshop()}
    <path fill="var(--field)" d="M56 222q36-35 187-43l104 2q113-19 177 2v50H56Z"/>
    <path fill="var(--road)" d="M310 182c-42 7-90 10-52 24q39 12-52 20h107q49-16 3-23q-71-11 26-21Z" stroke-width="1.6"/>
    <path d="M323 184q-98 14-44 21t-12 23" stroke="#e6a269" stroke-width="2" stroke-dasharray="11 9" opacity=".7"/>
    ${bush(66, 200, 0.9)}${bush(119, 181, 1.35)}${bush(177, 166, 1.12)}${bush(149, 201, 1)}${bush(430, 159, 1.8)}${bush(390, 178, 1.22)}${bush(357, 197, 1.4)}${bush(468, 190, 1.3)}
    <path fill="none" d="M88 145C99 100 147 137 184 110Q219 79 196 52" stroke-dasharray="4 6" stroke-width="1.4"/>
    <g class="tickets">${card(87, 117, -25, 0.86)}${card(148, 101, 19, 0.79)}${card(182, 53, -19, 0.58)}</g>
  </svg>`
}

export function doughnut() {
  return `<svg width="33" height="33" viewBox="0 0 36 36" aria-hidden="true" stroke-linecap="round" stroke="#2a213b" stroke-width="1.5">
    <path fill-rule="evenodd" fill="#fdab42" d="M2 18a16 16 0 1 0 32 0 16 16 0 1 0-32 0M13 18a5 5 0 1 1 10 0 5 5 0 1 1-10 0"/>
    <path fill-rule="evenodd" fill="#ff8fc1" stroke-width="1.1" d="M3 15C3 9 9 3 17 3c9-1 16 7 16 14-1 5-4 2-5 6-1 6-5 2-6 5-2 5-5 3-7 0-3-4-7 3-8-3-1-4-5-3-4-10ZM13 18a5 5 0 1 1 10 0 5 5 0 1 1-10 0"/>
    <g stroke-width="2"><path stroke="#fff6c4" d="M8 14l3-2m14-1 3 2M15 25l2 2"/><path stroke="#56378e" d="M14 7l2 2m-8 9 2 2m16-1 2-2"/><path stroke="#ffe135" d="M20 10l1-3m2 17 2-2"/></g>
  </svg>`
}
