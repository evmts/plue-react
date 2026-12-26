import { readFile, writeFile } from "node:fs/promises";
import { rng } from "../src/model.mjs";
import { decide, interval, p95, quantile } from "./gate.mjs";

const file = process.argv[2];
const raw = JSON.parse(await readFile(file, "utf8"));
const cells = {};
const round = (x) => Math.round(x * 10) / 10;
const VARIANTS = ["dom", "main", "worker"];
const rounds = (regime, variant, kind) => raw.trials
  .filter((t) => t.regime === regime && t.variant === variant)
  .sort((a, b) => a.round - b.round)
  .map((t) => t.samples.filter((s) => s.latency !== null && (kind === undefined || s.kind === kind)).map((s) => s.latency));
for (const regime of ["idle", "stream", "loaded"]) {
  cells[regime] = {};
  for (const variant of VARIANTS) {
    const by = rounds(regime, variant);
    const all = by.flat();
    cells[regime][variant] = {
      n: all.length,
      p50: round(quantile(all, 0.5)),
      p95: round(p95(all)),
      p95ci: interval(by, (r) => p95(r.flat()), rng(1)).map(round),
      locateP95: round(p95(rounds(regime, variant, "locate").flat())),
      rerunP95: round(p95(rounds(regime, variant, "rerun").flat())),
    };
  }
}
const paired = (regime) => rounds(regime, "dom").map((dom, i) => ({ dom, worker: rounds(regime, "worker")[i] }));
const cut = (pairs) => 1 - p95(pairs.flatMap((p) => p.worker)) / p95(pairs.flatMap((p) => p.dom));
const later = (pairs) => p95(pairs.flatMap((p) => p.worker)) - p95(pairs.flatMap((p) => p.dom));
const sum = (list, of) => list.reduce((total, item) => total + of(item), 0);
const guarded = raw.targets.filter((t) => t.guard === "painted");
const canvas = guarded.filter((t) => t.variant !== "dom");
const targets = {};
for (const t of raw.targets) {
  const into = (targets[`${t.variant}/${t.guard}${t.lag > 0 ? `/lag${t.lag}` : ""}`] ??= { clicks: 0, accepted: 0, wrong: 0, boundary: 0, unread: 0, offAim: 0, held: 0, refused: 0, atTried: 0, atActed: 0, atWrong: 0 });
  for (const key of ["clicks", "accepted", "wrong", "boundary", "unread", "offAim", "held", "refused"]) into[key] += t[key];
  into.atTried += t.assistive.tried;
  into.atActed += t.assistive.acted;
  into.atWrong += t.assistive.wrong;
}
const healthy = canvas.filter((t) => t.lag === 0);
const lasting = [...raw.trials, ...guarded].filter((t) => t.variant !== "dom" && !t.agree).length;
const decision = decide({
  loadedDom: p95(rounds("loaded", "dom").flat()),
  loadedWorker: p95(rounds("loaded", "worker").flat()),
  idleDom: p95(rounds("idle", "dom").flat()),
  idleWorker: p95(rounds("idle", "worker").flat()),
  wrong: sum(canvas, (t) => t.wrong + t.assistive.wrong),
  lasting,
  people: null,
});
// Added after the run: machine load fell sharply part way through, so show both parts.
const HEAVY = 4;
const strata = {};
for (const [name, keep] of [["contended", (l) => l >= HEAVY], ["quiet", (l) => l < HEAVY]]) {
  strata[name] = {};
  for (const regime of ["idle", "stream", "loaded"]) for (const variant of VARIANTS) {
    const all = raw.trials.filter((t) => t.regime === regime && t.variant === variant && keep(t.load)).flatMap((t) => t.samples.filter((s) => s.latency !== null).map((s) => s.latency));
    if (all.length > 0) strata[name][`${regime}/${variant}`] = { n: all.length, p50: round(quantile(all, 0.5)), p95: round(p95(all)) };
  }
}
const summary = {
  machine: raw.machine,
  rounds: raw.rounds,
  cells,
  loadedReduction: { value: round(cut(paired("loaded")) * 100), ci: interval(paired("loaded"), cut, rng(2)).map((x) => round(x * 100)), unit: "percent" },
  idlePenalty: { value: round(later(paired("idle"))), ci: interval(paired("idle"), later, rng(3)).map(round), unit: "ms" },
  strata,
  targets,
  wrongTargets: { healthy: sum(healthy, (t) => t.wrong + t.assistive.wrong), slowWorkerFault: sum(canvas, (t) => t.lag > 0 ? t.wrong + t.assistive.wrong : 0) },
  lasting,
  lostSamples: sum(raw.trials, (t) => t.samples.filter((s) => s.latency === null).length),
  missedClicks: sum(raw.trials, (t) => t.missed),
  heldInTrials: sum(raw.trials, (t) => t.held),
  errors: [...raw.trials, ...raw.targets].flatMap((t) => t.errors),
  decision,
};
// Every latency, one list per round, so the numbers can be recomputed without the raw capture log.
const samples = Object.fromEntries(["idle", "stream", "loaded"].flatMap((regime) => VARIANTS.map((variant) => [`${regime}/${variant}`, rounds(regime, variant).map((list) => list.map(round))])));
await writeFile(new URL("../results/samples.json", import.meta.url), `${JSON.stringify(samples)}\n`);
await writeFile(new URL("../results/summary.json", import.meta.url), `${JSON.stringify(summary, null, 2)}\n`);
console.log(JSON.stringify(summary, null, 1));
