// What was on screen, and when. A canvas click is resolved against this
// record, never against the newest state the person has not seen yet.
import { ROW_H, canRerun } from "./model.mjs";
import { COLUMNS } from "./paint.mjs";

/** A target that changed on screen this recently before a press is ambiguous. */
export const SETTLE_MS = 100;
const KEEP = 240;

export function targetAt(snap, x, y) {
  if (x < COLUMNS.action || x > COLUMNS.action + COLUMNS.actionWidth) return null;
  const at = Math.floor((y + snap.scrollTop) / ROW_H) - snap.first;
  if (at < snap.visible[0] || at >= snap.visible[1]) return null;
  const row = snap.rows[at];
  return row !== undefined && canRerun(row) ? { key: row.key, attempt: row.attempt } : null;
}

const waitingFor = (f) => f.at === null && !f.lost;
const same = (a, b) => (a === null ? b === null : b !== null && a.key === b.key && a.attempt === b.attempt);

export function createLedger() {
  let frames = [];
  let next = 1;
  let waiting = [];
  const settle = () => {
    const ready = waiting.filter((job) => !frames.some((f) => f.frame <= job.through && waitingFor(f)));
    waiting = waiting.filter((job) => !ready.includes(job));
    for (const job of ready) job.done();
  };
  const ledger = {
    sent(snap) {
      const frame = next++;
      frames.push({ frame, snap, at: null, shown: null, lost: false, digest: null });
      if (frames.length > KEEP) frames = frames.slice(-KEEP);
      return frame;
    },
    painted(frame, at, digest) {
      const found = frames.find((f) => f.frame === frame);
      if (found !== undefined) Object.assign(found, { at, digest });
      // Reports arrive in order, so an older frame with none was lost.
      frames = frames.filter((f) => f.at !== null || f.frame > frame);
      settle();
    },
    /**
     * Drawn is not visible: a slow compositor can hold a drawn frame back. The
     * thread that drew it reports again two animation frames later.
     */
    shown(frame, at) {
      const found = frames.find((f) => f.frame === frame);
      if (found !== undefined) found.shown = at;
    },
    skipped(frame) {
      frames = frames.filter((f) => f.frame !== frame);
      settle();
    },
    /** The newest painted frame. */
    latest: () => frames.filter((f) => f.at !== null).at(-1) ?? null,
    /** Diagnostics: when frames around `time` were drawn, and the row each put at `y`. */
    near: (y, time) => frames.filter((f) => f.at !== null && f.at > time - 500 && f.at < time + 200)
      .map((f) => [Math.round(f.at - time), f.snap.rows[Math.floor((y + f.snap.scrollTop) / ROW_H) - f.snap.first]?.serial ?? null]),
    firstWith: (marker) => frames.find((f) => f.at !== null && f.snap.marker === marker) ?? null,
    outstanding: () => frames.filter(waitingFor).length,
    /** Stop waiting for unreported frames. One that paints late is still recorded. */
    abandon() {
      for (const f of frames) if (f.at === null) f.lost = true;
      settle();
    },
    /**
     * The target the person saw at `time`. Every frame that may have been on
     * screen from SETTLE_MS before the press until the press must agree.
     */
    seenAt(x, y, time) {
      const shown = frames.filter((f) => f.at !== null && f.at <= time);
      if (shown.length === 0) return { target: null, moved: false };
      const last = targetAt(shown.at(-1).snap, x, y);
      let i = shown.length - 1;
      while (i > 0 && (shown[i].shown === null || shown[i].shown > time - SETTLE_MS)) i--;
      const agree = shown.slice(i).every((f) => same(targetAt(f.snap, x, y), last));
      return agree ? { target: last, moved: false } : { target: null, moved: true };
    },
    /** Run `done` once every frame sent so far has reported back. */
    whenSettled(done) {
      waiting.push({ through: next - 1, done });
      settle();
    },
  };
  return ledger;
}
