import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launch, open, serve, sleep } from "../bench/harness.mjs";
import { targets } from "../bench/targets.mjs";

let server;
let browser;
before(async () => {
  server = await serve();
  browser = await launch();
});
after(async () => {
  await browser.close();
  server.close();
});
const VARIANTS = ["dom", "main", "worker"];
const using = async (params, body) => {
  const session = await open(browser, server.url, params);
  try {
    await body(session);
    assert.deepEqual(session.errors, []);
  } finally {
    await session.close();
  }
};
const agreement = (page) => page.evaluate(() => window.pilot.agreement());
const accessible = async (cdp) => {
  const { nodes } = await cdp.send("Accessibility.getFullAXTree");
  return nodes.filter((n) => !n.ignored && ["table", "row", "cell", "button", "status"].includes(n.role?.value))
    .map((n) => `${n.role.value}:${n.name?.value ?? ""}:${(n.properties ?? []).filter((p) => ["disabled", "focusable"].includes(p.name)).map((p) => `${p.name}=${p.value.value}`).join()}`);
};

test("all three views expose the same accessibility tree", async () => {
  const trees = [];
  for (const variant of VARIANTS) await using({ variant, seed: 11 }, async ({ page, cdp }) => {
    await page.getByRole("button", { name: "Next failed check" }).click();
    await sleep(300);
    trees.push(await accessible(cdp));
  });
  assert.ok(trees[0].filter((n) => n.startsWith("row:")).length >= 28);
  assert.ok(trees[0].some((n) => n.startsWith("button:Rerun ")));
  assert.deepEqual(trees[1], trees[0]);
  assert.deepEqual(trees[2], trees[0]);
});

test("the keyboard alone finds, reruns and hears about a failed check", async () => {
  for (const variant of VARIANTS) await using({ variant, seed: 12 }, async ({ page }) => {
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    const label = await page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    assert.match(label, /^Rerun (lint|typecheck|unit|browser) on /);
    await page.keyboard.press("Enter");
    const log = await page.evaluate(() => window.pilot.log.actions);
    assert.equal(log.length, 1);
    assert.equal(log[0].accepted, true);
    const about = label.slice("Rerun ".length);
    assert.equal(await page.getByRole("status").textContent(), `Rerun requested: ${about}`);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), `Rerun requested: ${about}`, "focus stays");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => window.pilot.log.actions.length), 1, "no repeat");
    await page.waitForFunction((t) => document.querySelector("#status").textContent === t, `Passed: ${about}`);
    await sleep(100);
    assert.equal((await agreement(page)).agree, true);
  });
});

test("focus keeps its row through inserts and scrolling away", async () => {
  for (const variant of VARIANTS) await using({ variant, seed: 13, regime: "shifting" }, async ({ page }) => {
    await page.getByRole("button", { name: "Next failed check" }).click();
    const label = () => page.evaluate(() => document.activeElement.getAttribute("aria-label"));
    const was = await label();
    await page.evaluate(() => window.pilot.start());
    await sleep(1000);
    assert.equal(await label(), was);
    await page.evaluate(() => { document.querySelector("#scroller").scrollTop = 60000; });
    await sleep(500);
    assert.equal(await label(), was);
    await page.evaluate(() => window.pilot.stop());
  });
});

test("each accessible button sits on its painted button", async () => {
  await using({ variant: "worker", seed: 14 }, async ({ page }) => {
    await page.evaluate(() => { document.querySelector("#scroller").scrollTop = 24 * 333 + 7; });
    await sleep(400);
    const boxes = await page.evaluate(() => window.pilot.targets().map((t) => {
      const box = document.querySelector(`[data-key=${t.key}] button`).getBoundingClientRect();
      return t.x > box.left && t.x < box.right && t.y > box.top && t.y < box.bottom;
    }));
    assert.ok(boxes.length > 0 && boxes.every(Boolean));
  });
});

test("lost worker messages heal, and the pixels end on the current revision", async () => {
  await using({ variant: "worker", seed: 15, regime: "stream", drop: 2 }, async ({ page }) => {
    await page.evaluate(() => window.pilot.start());
    await sleep(1500);
    await page.evaluate(() => window.pilot.stop());
    let resent = 0;
    // Half of all messages are lost, so one resend may be lost as well.
    for (let i = 0; i < 6; i++) {
      await page.evaluate(() => { document.querySelector("#scroller").scrollTop += 48; });
      await sleep(1600);
      const state = await agreement(page);
      assert.equal(state.agree, true, JSON.stringify(state));
      resent = await page.evaluate(() => window.pilot.log.resent);
    }
    assert.ok(resent > 0, "the fault was exercised");
  });
});

test("a dead worker leaves the accessible table visible and working", async () => {
  await using({ variant: "worker", seed: 16 }, async ({ page }) => {
    await page.evaluate(() => window.pilot.killWorker());
    await page.getByRole("button", { name: "Next failed check" }).click();
    const target = await page.evaluate(() => window.pilot.targets().find((t) => t.selected));
    await page.mouse.click(target.x, target.y);
    const state = await page.evaluate(() => ({
      canvases: document.querySelectorAll("canvas").length,
      opacity: getComputedStyle(document.querySelector("#table")).opacity,
      actions: window.pilot.log.actions,
    }));
    assert.equal(state.canvases, 0);
    assert.equal(state.opacity, "1");
    assert.equal(state.actions.length, 1);
    assert.equal(state.actions[0].via, "pointer");
  });
});

const clicks = (guard, lag, seed) => targets(browser, server.url, { variant: "worker", guard, lag, seed, clicks: 40 });

test("captured pixels convict a naive click resolver on a slow worker", async () => {
  const naive = await clicks("latest", 150, 3);
  assert.ok(naive.wrong > 0, JSON.stringify(naive));
});

test("captured pixels clear the guarded resolver on a healthy worker", async () => {
  const guarded = await clicks("painted", 0, 3);
  assert.ok(guarded.accepted > 5, JSON.stringify(guarded));
  assert.equal(guarded.wrong, 0, JSON.stringify(guarded));
  assert.equal(guarded.assistive.wrong, 0);
  assert.equal(guarded.agree, true);
});

// Known broken, and one reason the pilot says stop: see "Result" in the README.
test("the guarded resolver survives a slow worker", { todo: "about 1 wrong target in 400 accepted clicks remains" }, async () => {
  for (const seed of [624, 625, 626, 627]) {
    const guarded = await clicks("painted", 150, seed);
    assert.equal(guarded.wrong, 0, JSON.stringify(guarded.cases));
  }
});
