// Synthetic data, the store, and a seeded event stream. No DOM, no clock.

export const ROW_H = 24;

/** mulberry32: small seeded generator, so every variant replays the same events. */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const CHECKS = ["lint", "typecheck", "unit", "browser"];
const WORDS = ["cache", "retry", "journal", "sandbox", "stream", "lease", "wiki", "graph", "signal", "plan"];

function branchRows(serial, random, failRate) {
  const name = `${WORDS[Math.floor(random() * WORDS.length)]}/${WORDS[Math.floor(random() * WORDS.length)]}-${serial}`;
  const rows = [{ key: `b${serial}`, serial, kind: "branch", branch: name, name, status: "", attempt: 0, duration: 0, detail: `${CHECKS.length} checks`, requested: false }];
  CHECKS.forEach((check, i) => {
    const roll = random();
    const status = roll < failRate ? "failed" : roll < failRate + 0.18 ? "running" : "passed";
    rows.push({ key: `c${serial + i + 1}`, serial: serial + i + 1, kind: "check", branch: name, name: check, status, attempt: 1, duration: Math.floor(random() * 900), detail: `step ${Math.floor(random() * 40)}/40`, requested: false });
  });
  return rows;
}

export function createStore({ seed = 1, branches = 1250, failRate = 0.12 } = {}) {
  const random = rng(seed);
  const rows = [];
  let serial = 1;
  const mint = (source) => {
    const made = branchRows(serial, source, failRate);
    serial += made.length;
    return made;
  };
  for (let i = 0; i < branches; i++) rows.push(...mint(random));
  let index = null;
  const store = {
    rows,
    revision: 1,
    indexOf(key) {
      if (index === null) index = new Map(rows.map((row, i) => [row.key, i]));
      return index.get(key) ?? -1;
    },
    get(key) {
      return rows[store.indexOf(key)];
    },
    patch(key, change) {
      const at = store.indexOf(key);
      if (at < 0) return false;
      rows[at] = { ...rows[at], ...change };
      store.revision++;
      return true;
    },
    /** Insert a branch at the branch boundary at or before `at`; returns where and how many rows. */
    insertBranch(at, source) {
      let to = Math.max(0, Math.min(at, rows.length));
      while (to > 0 && to < rows.length && rows[to].kind !== "branch") to--;
      const made = mint(source);
      rows.splice(to, 0, ...made);
      index = null;
      store.revision++;
      return { at: to, count: made.length };
    },
    nextFailed(after) {
      const start = after === null ? -1 : store.indexOf(after);
      for (let step = 1; step <= rows.length; step++) {
        const row = rows[(start + step + rows.length) % rows.length];
        if (row.status === "failed" && !row.requested) return row.key;
      }
      return null;
    },
    /**
     * Rerun one exact failed attempt. The caller names the attempt it saw, so
     * a late or repeated action is refused, never applied to a newer attempt.
     */
    rerun(key, attempt) {
      const row = store.get(key);
      if (row === undefined) return { accepted: false, reason: "gone" };
      if (row.requested) return { accepted: false, reason: "already-requested" };
      if (row.status !== "failed" || row.attempt !== attempt) return { accepted: false, reason: "stale" };
      store.patch(key, { requested: true });
      return { accepted: true, reason: "requested" };
    },
  };
  return store;
}

/**
 * One batch of stream events. Most land near `anchor`, so the visible rows
 * carry the load. `protect` keeps the benchmark's own target untouched.
 */
export function streamBatch(store, random, { anchor, count, insertChance = 0, insertNear = false, protect = null }) {
  const inserts = [];
  for (let i = 0; i < count; i++) {
    const near = random() < 0.7;
    const at = near ? anchor + Math.floor(random() * 30) : Math.floor(random() * store.rows.length);
    const roll = random();
    const row = store.rows[Math.max(0, Math.min(at, store.rows.length - 1))];
    if (row.kind !== "check" || row.key === protect || row.requested) continue;
    if (roll < 0.06) store.patch(row.key, { status: row.status === "running" ? (random() < 0.4 ? "failed" : "passed") : "running", attempt: row.status === "running" ? row.attempt : row.attempt + 1 });
    else store.patch(row.key, { duration: row.duration + 1, detail: `step ${Math.floor(random() * 40)}/40` });
  }
  if (random() < insertChance) {
    const at = insertNear ? anchor + Math.floor(random() * 12) : Math.floor(random() * store.rows.length);
    inserts.push(store.insertBranch(at, random));
  }
  return inserts;
}

export const canRerun = (row) => row.kind === "check" && row.status === "failed" && !row.requested;
export const statusWord = (row) => (row.requested ? "requested" : row.status);
export const actionLabel = (row) => `Rerun ${row.name} on ${row.branch}`;

/** The text a row must carry in both views. The digest covers identity, state and order. */
export const rowText = (row) => `${row.key}|${row.name}|${statusWord(row)}|${row.attempt}|${row.duration}|${row.detail}`;

export function digest(lines) {
  let h = 0x811c9dc5;
  for (const line of lines) {
    for (let i = 0; i < line.length; i++) h = Math.imul(h ^ line.charCodeAt(i), 0x01000193);
    h = Math.imul(h ^ 10, 0x01000193);
  }
  return (h >>> 0).toString(16);
}

/** The visible slice. Both views render this one object, so they share a revision. */
export function snapshot(store, view, overscan) {
  const total = store.rows.length;
  const top = Math.max(0, Math.floor(view.scrollTop / ROW_H));
  const bottom = Math.min(total, Math.ceil((view.scrollTop + view.height) / ROW_H));
  const first = Math.max(0, top - overscan);
  const rows = store.rows.slice(first, Math.min(total, bottom + overscan));
  return { revision: store.revision, view: view.epoch, total, scrollTop: view.scrollTop, first, rows, visible: [top - first, bottom - first], selected: view.selected, focused: view.focused, marker: view.marker };
}

export const visibleRows = (snap) => snap.rows.slice(snap.visible[0], snap.visible[1]);
