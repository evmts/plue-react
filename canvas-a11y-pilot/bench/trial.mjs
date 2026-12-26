import { rng } from "../src/model.mjs";
import { click, decode, open, press, record, sleep } from "./harness.mjs";

/**
 * Branch, failed check, rerun, `pairs` times. Latency runs from the browser's
 * input timestamp to the first captured frame whose pixels show the result.
 */
export async function trial(browser, base, { variant, regime, seed, pairs, record: capture = true }) {
  const session = await open(browser, base, { variant, regime, seed });
  const { page, cdp, errors } = session;
  const random = rng(seed + 99);
  try {
    await page.evaluate(() => document.querySelector("#scroller").focus());
    const film = capture ? await record(cdp) : { frames: [], stop: async () => {} };
    await page.evaluate(() => window.pilot.start());
    await sleep(600);
    let missed = 0;
    const drawn = new Map();
    const note = async () => {
      const [marker, at] = await page.evaluate(() => [window.pilot.view.marker, window.pilot.drawnAt(window.pilot.view.marker)]);
      if (at !== null) drawn.set(marker, at);
    };
    for (let i = 0; i < pairs; i++) {
      await press(cdp, "n");
      await sleep(320 + random() * 120);
      await note();
      const target = await page.evaluate(() => window.pilot.targets().find((t) => t.selected) ?? null);
      // The read above returns when the main thread is free. Spread the click
      // over a whole load period so it does not always land in the idle gap.
      await sleep(random() * 100);
      if (target === null) missed++;
      else await click(cdp, target.x, target.y);
      await sleep(320 + random() * 120);
      await note();
    }
    await page.evaluate(() => window.pilot.stop());
    await sleep(1800);
    await film.stop();
    const end = await page.evaluate(() => ({ log: window.pilot.log, agreement: window.pilot.agreement() }));
    const frames = await decode(browser, film.frames);
    const samples = end.log.inputs.map(({ kind, marker, at, handled }) => {
      const shown = frames.find((f) => f.at >= at && f.marker === marker);
      return { kind, latency: shown === undefined ? null : shown.at - at, wait: handled - at, drawn: drawn.has(marker) ? drawn.get(marker) - at : null };
    });
    return {
      variant, regime, seed, samples, missed, held: end.log.held, resent: end.log.resent,
      refused: end.log.actions.filter((a) => !a.accepted).length,
      agree: end.agreement.agree, frames: frames.length, errors,
    };
  } finally {
    await session.close();
  }
}
