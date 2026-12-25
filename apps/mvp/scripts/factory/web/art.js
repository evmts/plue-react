// Isometric plates, each built on the same 120 × 108 grid.
const path = (d, f = "none", w = 1.45, s = "#253735") =>
  '<path d="' + d + '" fill="' + f + '" stroke="' + s + '" stroke-width="' + w + '"/>'
const rep = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join("")
const palette = [
  ["#fffef4", "#e1dfd1", "#c5c6b9"],
  ["#b8f3dc", "#7ed6bc", "#48b297"],
  ["#dbe5ff", "#a2bef4", "#7699d8"],
  ["#ffe4a3", "#ffd077", "#d89149"],
  ["#73817e", "#455854", "#293c39"]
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
      path(`M${x} ${y}v-13l15 20.5Z`, "#96e4c8") +
      path(`M${x} ${y - 13}l41 -20.5 15 20.5 -41 20.5Z`, "#d6fae9") +
      path(`M${x + 4} ${y - 11.5}l37 -18.5`, "none", 1, "#86b9a5")
    )
  }) +
  rep(5, (i) => path(`M${20 + i * 7.5} ${53 + i * 3.75}l4.8 2.4v8l-4.8 -2.4Z`, "#244c43", 1)) +
  rep(6, (i) => path(`M${65 + i * 5.7} ${71 - i * 2.85}l3.6 -1.8v6l-3.6 1.8Z`, "#244c43", 0.8)) +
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
