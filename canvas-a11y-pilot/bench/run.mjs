// The measured run. Order is shuffled inside each round, so contention from
// other work on the machine falls on every variant.
import { writeFile } from "node:fs/promises";
import os from "node:os";
import { rng } from "../src/model.mjs";
import { launch, serve } from "./harness.mjs";
import { targets } from "./targets.mjs";
import { trial } from "./trial.mjs";

const rounds = Number(process.argv[2] ?? 8);
const pairs = Number(process.argv[3] ?? 12);
const server = await serve();
const browser = await launch();
const raw = { rounds, pairs, machine: { cpus: os.cpus().length, model: os.cpus()[0].model, chromium: browser.version(), node: process.version }, trials: [], targets: [] };
const random = rng(20261225);
const save = () => writeFile(new URL("../results/raw.json", import.meta.url), JSON.stringify(raw));
const shuffle = (list) => {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
  return list;
};
for (let round = 0; round < rounds; round++) {
  const cells = ["idle", "stream", "loaded"].flatMap((regime) => ["dom", "main", "worker"].map((variant) => ({ regime, variant })));
  for (const cell of shuffle(cells)) {
    const load = os.loadavg()[0];
    const result = await trial(browser, server.url, { ...cell, seed: 100 + round, pairs });
    raw.trials.push({ round, load, ...result });
  }
  // The last entry is a control: a slow worker with the naive resolver must be caught.
  const checks = [["dom", "painted", 0], ["main", "painted", 0], ["worker", "painted", 0], ["worker", "painted", 150], ["worker", "latest", 150]];
  for (const [variant, guard, lag] of shuffle(checks)) raw.targets.push({ round, ...(await targets(browser, server.url, { variant, guard, lag, seed: 500 + round, clicks: 40 })) });
  await save();
  console.log(`round ${round + 1}/${rounds}, load ${os.loadavg()[0].toFixed(1)}`);
}
await browser.close();
server.close();
