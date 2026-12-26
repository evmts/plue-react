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
    <path fill="#b19aee" d="M-23 0C-17 30-20 59-38 101H38C22 65 17 30 23 0Z"/>
    <path fill="#d7ccff" stroke="none" d="M-22 2Q-18 52-35 99H2Q14 55 8 3Z"/>
    <path fill="#f2eaff" stroke="none" d="M-15 4Q-11 50-26 96H-19Q-6 51-9 4Z"/>
    <path fill="#8773c2" stroke="none" d="M21 7Q18 50 35 99H22Q14 53 17 7Z"/>
    <path d="M-20 26q20 5 40 0M-24 62q24 6 48 0" fill="none" stroke="#74609c" stroke-width="1"/>
    <path fill="#9582cb" d="M-25 0q25 5 50 0v6q-25 6-50 0Z"/>
    <ellipse rx="25" ry="3" fill="#504774"/>
  </g>`
const bush = (x, y, scale) => `
  <g transform="translate(${x} ${y}) scale(${scale})">
    <path fill="var(--leaves)" d="M0 32Q-4 14 9 15C7 8 15 3 21 8C25-6 46-3 45 11C52 7 62 11 60 20Q72 16 76 32Z"/>
    <path fill="var(--leaf-light)" stroke="none" d="M13 13Q16 7 22 11C29-4 43 2 42 11Q33 6 29 16Q20 11 13 13"/>
    <path d="M19 23q0-5 6-4m13 0q3-5 7-1" fill="none" stroke-width="1.2"/>
  </g>`

export function skyline() {
  return `<svg class="skyline" viewBox="0 0 400 170" fill="none" aria-hidden="true" stroke="#292547" stroke-width="1.75" stroke-linejoin="round" stroke-linecap="round">
    <g stroke="none">
      <circle fill="#fff2a0" cx="341" cy="42" r="23"/>
      <g class="stars" fill="#fffadd">
        <path fill="var(--sky)" d="M344 17a23 23 0 0 0 20 33l9-23Z"/>
        <path d="M112 25l2 6 6 2-6 2-2 6-2-6-6-2 6-2ZM309 12l1 4 4 1-4 1-1 4-1-4-4-1 4-1ZM167 67l1 4 4 1-4 1-1 4-1-4-4-1 4-1Z"/>
      </g>
      <g fill="var(--cloud)">
        <path d="M28 57q-12-6 6-10q1-13 16-10q13-20 27-2q11-2 14 9q27 0 21 10q-32 5-84 3Z"/>
        <path d="M276 78q-1-10 22-9q0-13 16-10q10-19 28-8q7-8 18-2q14-23 33-6q7-7 20 1v33Z"/>
        <path d="M177 43q-9-10 6-15q-1-9 14-8q3-11 13-8q5-11 19-6q11-6 20 1q15-5 19 4q17 2 6 9q-6 5-18 1q-3 7-18 7q-2 9-16 6q0 9-12 9l-4 11h-20Z"/>
      </g>
      <path fill="var(--ridge)" d="M0 158Q42 115 87 123Q149 82 217 110Q257 89 313 104Q358 68 415 80V175H0Z"/>
      <path fill="var(--hill)" d="M-8 169Q80 110 178 134Q215 97 305 120Q373 96 410 115V180H-8Z"/>
    </g>
    <path class="birds" d="M116 65q5-3 9 3q2-6 8-6m7-7q4-2 7 2q0-5 5-5" stroke-width="1.5"/>
    <g stroke-width="1.3"><path d="M14 93q42 46 91 5q33 25 62 14m-159-11q41 50 97 3q32 29 68 16M332 100q36 21 85-8m-85 14q36 26 90-6"/>
    <path d="M105 93l5 73M96 99l18-2M98 105l16-2M365 91l-4 75M354 96l20 1M354 102l21 1" stroke-width="2.4"/></g>
    ${tower(190, 48, 0.98)}${tower(246, 63, 0.81)}
    <path fill="#ffd535" d="M231 145v-32q0-7 6-7h34V83h8v26q0 5-5 5h-35v31Z"/>
    <path fill="#ff826d" d="M271 104V35h13v69Z"/>
    <path fill="#fff9cf" d="M271 49h13v10h-13ZM271 71h13v10h-13ZM269 35h17v6h-17Z"/>
    <path fill="var(--cloud)" stroke="none" d="M273 32q-8-8 3-12q3-8 14-5q10-9 20 0q10 7-2 10q-5 5-15 2q-1 6-12 5Z"/>
    <path fill="#ff9582" d="M139 166v-52l34-18v18l33-18v18l34-18v70Z"/>
    <path fill="#c36267" d="M240 96l32 15v54h-32Z"/>
    <path d="M136 115l37-19m-3 19l36-19m-3 19l37-19" stroke-width="3"/>
    <path d="M145 138h89m-89 5h89" stroke="#f4bb83" stroke-width="2.4"/>
    ${rep(6, (i) => `<path fill="var(--glass)" d="M${147 + 15 * i} 119h9v13h-9Z"/>`)}
    <path fill="#fccc50" d="M242 167v-48h100v48Z"/>
    <path fill="#dd8551" d="M342 119l20 7v41h-20Z"/>
    <path fill="#fff5bb" d="M239 115h105v7H239Z"/>
    <path fill="var(--glass)" d="M254 131h75v14h-75Z"/>
    <path d="M269 132v13m15-13v13m15-13v13m15-13v13"/>
    <path d="M300 119V93m29 26V93M300 94l29 20m-29 0l29-20" stroke-width="2.4"/>
    <g transform="translate(314 81) rotate(-10)">
      <ellipse fill="#ffd737" rx="25" ry="25"/>
      <path fill="#ffef96" stroke="none" d="M-21 0a21 21 0 0 1 36-14Q-11-21-21 5Z"/>
      <path d="M-13-1 0-8 13-1 0 6ZM-13 5l13 7 13-7m-26 6 13 7 13-7" transform="translate(0 -4)" stroke-width="2.6"/>
    </g>
    <path d="M175 86C137 92 110 69 93 83S78 95 67 98" stroke-width="1.4" stroke-dasharray="4 5"/>
    ${card(67, 77, -19, 0.69)}${card(124, 70, 18, 0.84)}${card(150, 42, -17, 0.43)}
    ${bush(38, 161, 1)}${bush(88, 141, 1.3)}${bush(155, 155, 0.9)}${bush(324, 140, 1.3)}${bush(287, 155, 0.9)}
    <path fill="var(--leaves)" d="M117 178q21-18 70-11q30-22 63-11q21-8 55 10l40 12Z"/>
  </svg>`
}

export function doughnut() {
  return `<svg width="33" height="33" viewBox="0 0 36 36" aria-hidden="true" stroke-linecap="round" stroke="#2a213b" stroke-width="1.5">
    <path fill-rule="evenodd" fill="#fdab42" d="M2 18a16 16 0 1 0 32 0 16 16 0 1 0-32 0M13 18a5 5 0 1 1 10 0 5 5 0 1 1-10 0"/>
    <path fill-rule="evenodd" fill="#ff8fc1" stroke-width="1.1" d="M3 15C3 9 9 3 17 3c9-1 16 7 16 14-1 5-4 2-5 6-1 6-5 2-6 5-2 5-5 3-7 0-3-4-7 3-8-3-1-4-5-3-4-10ZM13 18a5 5 0 1 1 10 0 5 5 0 1 1-10 0"/>
    <g stroke-width="2"><path stroke="#fff6c4" d="M8 14l3-2m14-1 3 2M15 25l2 2"/><path stroke="#56378e" d="M14 7l2 2m-8 9 2 2m16-1 2-2"/><path stroke="#ffe135" d="M20 10l1-3m2 17 2-2"/></g>
  </svg>`
}
