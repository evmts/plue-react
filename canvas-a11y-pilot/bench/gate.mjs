// The decision rule, fixed before the measured run. Thresholds are the
// assignment's own and are imagined, not product targets.
export const RULE = { goReduction: 0.3, idlePenaltyMs: 16.7, killMargin: 0.1 };

export function quantile(values, q) {
  if (values.length === 0) throw new Error("no samples");
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)];
}
export const p95 = (values) => quantile(values, 0.95);

/** Resample whole rounds: samples inside one round share the machine's mood. */
export function interval(rounds, statistic, random, draws = 4000) {
  const made = [];
  for (let i = 0; i < draws; i++) made.push(statistic(rounds.map(() => rounds[Math.floor(random() * rounds.length)])));
  return [quantile(made, 0.025), quantile(made, 0.975)];
}

/**
 * `people` is null until real screen-reader sessions have run. Without them
 * the answer can be a kill or a hold, never a go.
 */
export function decide({ loadedDom, loadedWorker, idleDom, idleWorker, wrong, lasting, people }) {
  const reduction = 1 - loadedWorker / loadedDom;
  const idlePenalty = idleWorker - idleDom;
  const kills = [];
  if (loadedDom <= loadedWorker * (1 + RULE.killMargin)) kills.push("DOM is within 10% of the worker under load");
  if (wrong > 0) kills.push("a wrong-target action happened");
  const unmet = [];
  if (reduction < RULE.goReduction) unmet.push("loaded p95 is not 30% lower");
  if (idlePenalty > RULE.idlePenaltyMs) unmet.push("idle p95 is more than 16.7 ms worse");
  if (lasting > 0) unmet.push("a revision mismatch lasted");
  const automated = kills.length === 0 && unmet.length === 0;
  const peoplePass = people !== null && people.canvas >= 4 && people.canvas >= people.dom;
  return {
    outcome: kills.length > 0 ? "KILL" : !automated ? "HOLD" : people === null ? "RUN SESSIONS" : peoplePass ? "GO" : "HOLD",
    reduction, idlePenalty, kills, unmet,
  };
}
