import { ROW_H, rng } from "../src/model.mjs";
import { click, decode, open, record, sleep } from "./harness.mjs";

/**
 * Click failed checks while branches are inserted among the visible rows.
 * The oracle never asks the page what was shown: it reads each row's identity
 * code out of captured pixels at the moment of the press.
 */
export async function targets(browser, base, { variant, guard = "painted", lag = 0, seed, clicks }) {
  const session = await open(browser, base, { variant, guard, seed, lag: String(lag), regime: "shifting", codes: "1" });
  const { page, cdp, errors } = session;
  const random = rng(seed + 5);
  const presses = [];
  const assistive = { tried: 0, acted: 0, gone: 0, wrong: 0 };
  try {
    await cdp.send("Accessibility.enable");
    const film = await record(cdp, 70);
    await page.evaluate(() => window.pilot.start());
    await sleep(400);
    for (let i = 0; i < clicks; i++) {
      if (i % 4 === 3) {
        // What an assistive technology does: read a name, pause, invoke that node.
        const { nodes } = await cdp.send("Accessibility.getFullAXTree");
        const buttons = nodes.filter((n) => n.role?.value === "button" && /^Rerun (?!requested)/.test(n.name?.value ?? "") && !n.properties?.some((p) => p.name === "disabled" && p.value.value === true));
        if (buttons.length > 0) {
          const pick = buttons[Math.floor(random() * buttons.length)];
          await sleep(random() * 250);
          const before = await page.evaluate(() => window.pilot.log.actions.length);
          const invoked = await cdp.send("DOM.resolveNode", { backendNodeId: pick.backendDOMNodeId })
            .then(({ object }) => cdp.send("Runtime.callFunctionOn", { objectId: object.objectId, functionDeclaration: "function () { this.click() }" }))
            .then(() => true, () => false);
          const made = await page.evaluate((from) => window.pilot.log.actions.slice(from).map((a) => ({ ...a, name: `Rerun ${window.pilot.store.get(a.key).name} on ${window.pilot.store.get(a.key).branch}` })), before);
          assistive.tried++;
          if (!invoked || made.length === 0) assistive.gone++;
          else assistive.acted++;
          assistive.wrong += made.filter((a) => a.accepted && a.name !== pick.name.value).length;
        }
      } else {
        const shown = await page.evaluate(() => window.pilot.targets());
        if (shown.length > 0) {
          const aim = shown[Math.floor(random() * shown.length)];
          await sleep(random() * 250);
          presses.push({ ...aim, at: Date.now() });
          await click(cdp, aim.x, aim.y);
        }
      }
      await sleep(120);
    }
    await page.evaluate(() => window.pilot.stop());
    await sleep(1800);
    await film.stop();
    const { log, agreement } = await page.evaluate(() => ({ log: window.pilot.log, agreement: window.pilot.agreement() }));
    const frames = await decode(browser, film.frames, { rows: true });
    const pointer = log.actions.filter((a) => a.via === "pointer");
    const accepted = pointer.filter((a) => a.accepted);
    let wrong = 0;
    let boundary = 0;
    let unread = 0;
    let offAim = 0;
    const cases = [];
    for (const action of accepted) {
      const line = Math.floor((action.y - 40) / ROW_H);
      const seen = frames.filter((f) => f.at <= action.at);
      const last = seen.at(-1);
      if (last === undefined) {
        unread++;
        continue;
      }
      const shown = last.codes[line];
      const recent = new Set(frames.filter((f) => f.at > action.at - 34 && f.at <= action.at + 34).concat(last).map((f) => f.codes[line]));
      if (shown !== action.serial) {
        if (recent.has(action.serial)) boundary++;
        else {
          wrong++;
          // Enough to replay it: what each captured frame showed around the press.
          const near = frames.filter((f) => f.at > action.at - 500 && f.at < action.at + 200);
          cases.push({ acted: action.serial, shown, frames: near.map((f) => [Math.round(f.at - action.at), f.codes[line]]), drawn: action.drawn });
        }
      }
      // The press nearest in time at this point; it says which row was aimed at.
      const aim = presses.filter((p) => p.y === action.y).sort((a, b) => Math.abs(a.at - action.at) - Math.abs(b.at - action.at))[0];
      if (aim?.key !== action.key) offAim++;
    }
    return { variant, guard, lag, seed, clicks: presses.length, accepted: accepted.length, wrong, boundary, unread, offAim, cases, held: log.held, refused: pointer.length - accepted.length, assistive, agree: agreement.agree, frames: frames.length, errors };
  } finally {
    await session.close();
  }
}
