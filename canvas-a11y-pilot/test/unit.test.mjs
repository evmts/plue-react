import assert from "node:assert/strict";
import test from "node:test";
import { decide, interval, p95 } from "../bench/gate.mjs";
import { createLedger, targetAt } from "../src/ledger.mjs";
import { ROW_H, createStore, rng, snapshot, streamBatch } from "../src/model.mjs";
import { COLUMNS } from "../src/paint.mjs";

const X = COLUMNS.action + 10;
const viewOf = (over = {}) => ({ scrollTop: 0, height: ROW_H * 10, selected: null, focused: null, marker: 0, epoch: 1, ...over });
const failing = () => createStore({ seed: 3, branches: 40, failRate: 1 });

test("the same seed replays the same stream", () => {
  const run = () => {
    const store = createStore({ seed: 9, branches: 50 });
    const random = rng(4);
    for (let i = 0; i < 50; i++) streamBatch(store, random, { anchor: 5, count: 20, insertChance: 0.5, insertNear: true });
    return JSON.stringify([store.revision, store.rows]);
  };
  assert.equal(run(), run());
});

test("inserts keep branches whole and identities unique", () => {
  const store = createStore({ seed: 2, branches: 20 });
  const random = rng(8);
  for (let i = 0; i < 200; i++) store.insertBranch(Math.floor(random() * store.rows.length), random);
  assert.equal(new Set(store.rows.map((r) => r.key)).size, store.rows.length);
  store.rows.forEach((row, i) => {
    assert.equal(row.kind, i % 5 === 0 ? "branch" : "check");
    assert.equal(row.branch, store.rows[i - (i % 5)].name);
    assert.equal(store.indexOf(row.key), i);
  });
});

test("a rerun applies once, to the attempt that was seen", () => {
  const store = failing();
  const { key, attempt } = store.get(store.nextFailed(null));
  assert.equal(store.rerun(key, attempt + 1).reason, "stale");
  assert.equal(store.rerun("c999999", 1).reason, "gone");
  assert.equal(store.rerun(key, attempt).accepted, true);
  assert.equal(store.rerun(key, attempt).reason, "already-requested");
});

test("next failed wraps, skips requested rows and ends", () => {
  const store = failing();
  const failed = store.rows.filter((r) => r.status === "failed").map((r) => r.key);
  assert.equal(store.nextFailed(failed.at(-1)), failed[0]);
  for (const key of failed) store.rerun(key, 1);
  assert.equal(store.nextFailed(null), null);
});

test("a click resolves to the row that was painted, not the newest row", () => {
  const store = failing();
  const ledger = createLedger();
  const before = snapshot(store, viewOf(), 2);
  ledger.painted(ledger.sent(before), 1000, "a");
  store.insertBranch(0, rng(1));
  const after = snapshot(store, viewOf(), 2);
  ledger.shown(1, 1010);
  const late = ledger.sent(after);
  const y = ROW_H * 1.5;
  assert.notEqual(targetAt(before, X, y).key, targetAt(after, X, y).key);
  let seen = null;
  ledger.whenSettled(() => { seen = ledger.seenAt(X, y, 1500); });
  assert.equal(seen, null, "waits while a frame is in flight");
  ledger.painted(late, 1600, "b");
  assert.deepEqual(seen, { target: targetAt(before, X, y), moved: false });
  assert.deepEqual(ledger.seenAt(X, y, 1599), { target: targetAt(before, X, y), moved: false });
  assert.deepEqual(ledger.seenAt(X, y, 1900), { target: null, moved: true }, "drawn, but not known to be visible");
  ledger.shown(late, 1910);
  assert.deepEqual(ledger.seenAt(X, y, 2009), { target: null, moved: true }, "just moved");
  assert.deepEqual(ledger.seenAt(X, y, 2010), { target: targetAt(after, X, y), moved: false });
});

test("skipped and lost frames never block or resolve a click", () => {
  const store = failing();
  const ledger = createLedger();
  const snap = snapshot(store, viewOf(), 0);
  ledger.painted(ledger.sent(snap), 10, "a");
  ledger.sent(snap); // lost
  const skipped = ledger.sent(snap);
  const last = ledger.sent(snap);
  let ran = 0;
  ledger.whenSettled(() => ran++);
  ledger.skipped(skipped);
  assert.equal(ran, 0);
  ledger.painted(last, 20, "b");
  assert.equal(ran, 1);
  assert.equal(ledger.outstanding(), 0);
  assert.deepEqual(createLedger().seenAt(X, 5, 1), { target: null, moved: false });
});

test("a frame that paints after it was given up is still what the person sees", () => {
  const store = failing();
  const ledger = createLedger();
  const before = snapshot(store, viewOf(), 2);
  const first = ledger.sent(before);
  ledger.painted(first, 10, "a");
  ledger.shown(first, 20);
  store.insertBranch(0, rng(1));
  const after = snapshot(store, viewOf(), 2);
  const slow = ledger.sent(after);
  ledger.abandon();
  assert.equal(ledger.outstanding(), 0);
  ledger.painted(slow, 700, "b");
  ledger.shown(slow, 720);
  assert.deepEqual(ledger.seenAt(X, ROW_H * 1.5, 900).target, targetAt(after, X, ROW_H * 1.5));
});

test("only a visible failed check's button is a target", () => {
  const store = failing();
  const snap = snapshot(store, viewOf({ scrollTop: ROW_H * 5 }), 3);
  assert.equal(targetAt(snap, X, 1), null, "branch row");
  assert.equal(targetAt(snap, X, ROW_H + 1).key, store.rows[6].key);
  assert.equal(targetAt(snap, COLUMNS.action - 1, ROW_H + 1), null);
  assert.equal(targetAt(snap, COLUMNS.action + COLUMNS.actionWidth + 1, ROW_H + 1), null);
  assert.equal(targetAt(snap, X, ROW_H * 10 + 1), null, "overscan below");
  assert.equal(targetAt(snap, X, -1), null, "overscan above");
});

const base = { loadedDom: 100, loadedWorker: 60, idleDom: 30, idleWorker: 40, wrong: 0, lasting: 0, people: null };
test("the decision rule", () => {
  assert.equal(decide(base).outcome, "RUN SESSIONS");
  assert.equal(decide({ ...base, people: { canvas: 4, dom: 4 } }).outcome, "GO");
  assert.equal(decide({ ...base, people: { canvas: 4, dom: 5 } }).outcome, "HOLD");
  assert.equal(decide({ ...base, people: { canvas: 3, dom: 3 } }).outcome, "HOLD");
  assert.equal(decide({ ...base, loadedWorker: 71 }).outcome, "HOLD");
  assert.equal(decide({ ...base, loadedWorker: 91 }).outcome, "KILL");
  assert.equal(decide({ ...base, loadedWorker: 150 }).outcome, "KILL");
  assert.equal(decide({ ...base, idleWorker: 47 }).outcome, "HOLD");
  assert.equal(decide({ ...base, lasting: 1 }).outcome, "HOLD");
  assert.equal(decide({ ...base, wrong: 1, people: { canvas: 5, dom: 5 } }).outcome, "KILL");
});

test("p95 is a nearest rank and the interval brackets it", () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(p95(values), 95);
  assert.throws(() => p95([]));
  const [low, high] = interval([values, values.map((v) => v + 20)], (r) => p95(r.flat()), rng(1), 200);
  assert.ok(low <= 95 && high >= 115);
});
