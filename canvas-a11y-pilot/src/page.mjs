import { ROW_H, canRerun, createStore, rng, snapshot, streamBatch, visibleRows } from "./model.mjs";
import { COLUMNS, MARKER, paint } from "./paint.mjs";
import { createLedger, targetAt } from "./ledger.mjs";
import { createSemanticTable } from "./semantic.mjs";

const params = new URLSearchParams(location.search);
const option = (name, fallback) => params.get(name) ?? fallback;
const variant = option("variant", "dom"); // dom | main | worker
const regime = option("regime", "idle"); // idle | stream | loaded | shifting
const guard = option("guard", "painted"); // painted | latest (negative control)
const dropEvery = Number(option("drop", "0"));
const codes = option("codes", "0") === "1";
const seed = Number(option("seed", "1"));
const OVERSCAN = 8;
const RESEND_MS = 500;
const size = { width: 1000, height: 672, dpr: devicePixelRatio, codes, lag: Number(option("lag", "0")) };

const epoch = (stamp) => performance.timeOrigin + stamp;
const store = createStore({ seed, failRate: regime === "shifting" ? 0.5 : 0.12 });
const view = { scrollTop: 0, height: size.height, selected: null, focused: null, marker: 0, epoch: 0 };
const scroller = document.querySelector("#scroller");
const status = document.querySelector("#status");
const root = document.createElement("div");
root.id = "table";
root.setAttribute("role", "table");
root.setAttribute("aria-label", "Checks by branch");

const ledger = createLedger();
const log = { actions: [], inputs: [], held: 0, resent: 0, mismatches: 0, fallback: false };
let canvas = null;
let worker = null;
let context = null;
let painter = variant;
let posts = 0;
let markers = [];

if (variant !== "dom") {
  canvas = document.createElement("canvas");
  canvas.setAttribute("aria-hidden", "true");
  root.className = "layer";
}
const holder = document.createElement("div");
if (canvas !== null) holder.append(canvas);
holder.append(root);
if (variant === "dom") {
  const strip = document.createElement("div");
  strip.className = "marker";
  strip.setAttribute("aria-hidden", "true");
  markers = Array.from({ length: MARKER.bits }, (_, bit) => {
    const mark = document.createElement("i");
    mark.style.left = `${size.width - (bit + 1) * MARKER.size}px`;
    strip.append(mark);
    return mark;
  });
  holder.prepend(strip);
}
scroller.append(holder);
const table = createSemanticTable(root, { codes });

/** A lost worker must not leave a blank page: the accessible table becomes the visible one. */
const showTable = () => {
  if (painter === "dom") return;
  painter = "dom";
  log.fallback = true;
  canvas.remove();
  root.className = "";
  ledger.abandon();
  flush();
};

if (variant === "main") {
  canvas.width = size.width * size.dpr;
  canvas.height = size.height * size.dpr;
  context = canvas.getContext("2d", { alpha: false });
} else if (variant === "worker") {
  worker = new Worker("/src/worker.mjs", { type: "module" });
  worker.onmessage = ({ data }) => {
    if (data.type === "painted") ledger.painted(data.frame, data.at, data.digest);
    else if (data.type === "shown") ledger.shown(data.frame, data.at);
    else ledger.skipped(data.frame);
  };
  worker.onerror = showTable;
  const surface = canvas.transferControlToOffscreen();
  worker.postMessage({ type: "init", canvas: surface, size }, [surface]);
}

let watchdog = 0;
function present(snap) {
  if (painter === "dom") {
    markers.forEach((mark, bit) => {
      const color = (snap.marker >> bit) & 1 ? "#000" : "#fff";
      if (mark.dataset.color !== color) {
        mark.dataset.color = color;
        mark.style.background = color;
      }
    });
    return;
  }
  const frame = ledger.sent(snap);
  if (painter === "main") {
    ledger.painted(frame, epoch(performance.now()), paint(context, snap, size));
    requestAnimationFrame(() => requestAnimationFrame(() => ledger.shown(frame, epoch(performance.now()))));
    return;
  }
  posts++;
  if (dropEvery === 0 || posts % dropEvery !== 0) worker.postMessage({ type: "frame", frame, snap });
  if (watchdog === 0) watchdog = setTimeout(checkPainted, RESEND_MS);
}

/** Resend when the newest pixels have not caught up with the accessible table. */
function checkPainted() {
  watchdog = 0;
  if (painter !== "worker" || ledger.outstanding() === 0) return;
  const painted = ledger.latest();
  if (painted !== null && painted.snap.view === view.epoch) return ledger.abandon();
  if (painted !== null && painted.at > epoch(performance.now()) - RESEND_MS) {
    watchdog = setTimeout(checkPainted, RESEND_MS);
    return;
  }
  log.resent++;
  ledger.abandon();
  flush();
}

let scheduled = false;
function flush() {
  view.epoch++;
  const snap = snapshot(store, view, OVERSCAN);
  present(snap); // pixels first, so a worker paints while this thread builds the table
  const at = view.focused === null ? -1 : store.indexOf(view.focused);
  table.sync(snap, at < 0 ? null : { row: store.rows[at], index: at });
  current = snap;
}
let current = null;
const flushSoon = () => {
  if (scheduled) return;
  scheduled = true;
  requestAnimationFrame(() => {
    scheduled = false;
    flush();
  });
};

const scrollTo = (top) => {
  view.scrollTop = Math.max(0, Math.min(top, store.rows.length * ROW_H - size.height));
  root.style.height = `${store.rows.length * ROW_H}px`;
  scroller.scrollTop = view.scrollTop;
};
scroller.addEventListener("scroll", () => {
  if (Math.abs(scroller.scrollTop - view.scrollTop) < 1) return;
  view.scrollTop = scroller.scrollTop;
  flushSoon();
});

const mark = (kind, event) => {
  view.marker = (view.marker + 1) % (1 << MARKER.bits);
  log.inputs.push({ kind, marker: view.marker, at: epoch(event.timeStamp), handled: epoch(performance.now()) });
};

function selectNext(event) {
  const key = store.nextFailed(view.selected);
  if (key === null) return;
  mark("locate", event);
  view.selected = key;
  view.focused = key;
  scrollTo((store.indexOf(key) - 12) * ROW_H);
  flush();
  table.button(key)?.focus({ preventScroll: true });
}

function act(target, event, via) {
  const result = store.rerun(target.key, target.attempt);
  log.actions.push({ key: target.key, serial: store.get(target.key)?.serial, via, at: epoch(event.timeStamp), y: event.clientY, drawn: codes ? ledger.near(event.clientY - 40, epoch(event.timeStamp)) : undefined, ...result });
  if (!result.accepted) return;
  const row = store.get(target.key);
  mark("rerun", event);
  view.selected = target.key;
  view.focused = target.key;
  flush();
  table.button(target.key)?.focus({ preventScroll: true });
  status.textContent = `Rerun requested: ${row.name} on ${row.branch}`;
  setTimeout(() => {
    store.patch(target.key, { requested: false, status: "running", attempt: row.attempt + 1 });
    flushSoon();
    setTimeout(() => {
      store.patch(target.key, { status: "passed" });
      status.textContent = `Passed: ${row.name} on ${row.branch}`;
      flushSoon();
    }, 900);
  }, 300);
}

document.querySelector("#next").addEventListener("click", selectNext);
scroller.addEventListener("keydown", (event) => {
  if (event.key === "n" && !event.ctrlKey && !event.metaKey && !event.altKey) selectNext(event);
});
// Native buttons serve the DOM variant, keyboards and assistive technology.
root.addEventListener("click", (event) => {
  const button = event.target.closest("button");
  if (button === null || button.getAttribute("aria-disabled") === "true") return;
  act({ key: button.closest(".row").dataset.key, attempt: Number(button.dataset.attempt) }, event, event.detail === 0 ? "keyboard-or-at" : "pointer");
});
root.addEventListener("focusin", (event) => {
  const key = event.target.closest(".row")?.dataset.key ?? null;
  if (key === null || key === view.focused) return;
  view.focused = key;
  const top = store.indexOf(key) * ROW_H;
  if (top < view.scrollTop || top + ROW_H > view.scrollTop + size.height) scrollTo(top - size.height / 2);
  flushSoon();
});

if (canvas !== null) {
  const point = (event) => {
    const box = canvas.getBoundingClientRect();
    return [event.clientX - box.left, event.clientY - box.top];
  };
  let pressed = null;
  canvas.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    pressed = { point: point(event), at: epoch(event.timeStamp) };
  });
  canvas.addEventListener("mousedown", (event) => event.preventDefault());
  canvas.addEventListener("click", (event) => {
    const down = pressed;
    pressed = null;
    if (down === null) return;
    const up = point(event);
    if (guard === "latest") {
      const target = targetAt(snapshot(store, view, OVERSCAN), ...up);
      if (target !== null) act(target, event, "pointer");
      return;
    }
    // Frames still in flight may already be on screen. Wait to learn when they landed.
    ledger.whenSettled(() => {
      const a = ledger.seenAt(...down.point, down.at);
      const b = ledger.seenAt(...up, epoch(event.timeStamp));
      if (a.moved || b.moved || (a.target?.key ?? null) !== (b.target?.key ?? null)) {
        log.held++;
        status.textContent = "Row moved. Try again.";
      } else if (b.target !== null) act(b.target, event, "pointer");
    });
  });
}

// ---- synthetic load ----
let timers = [];
const spin = (ms) => {
  const end = performance.now() + ms;
  while (performance.now() < end);
};
function start() {
  const random = rng(seed + 1000);
  if (regime === "idle") return;
  const shifting = regime === "shifting";
  const began = performance.now();
  let batches = 0;
  const tick = () => {
    const due = Math.floor((performance.now() - began) / 50);
    for (; batches < due; batches++) {
      const anchor = Math.floor(view.scrollTop / ROW_H);
      const inserts = streamBatch(store, random, { anchor, count: shifting ? 4 : 30, insertChance: shifting ? 0.35 : 0.05, insertNear: shifting, protect: view.selected });
      // Rows added above the viewport must not move what is being read.
      for (const { at, count } of inserts) if (at < Math.floor(view.scrollTop / ROW_H)) scrollTo(view.scrollTop + count * ROW_H);
    }
    flushSoon();
  };
  timers.push(setInterval(tick, 50));
  if (regime === "loaded") {
    const work = () => {
      spin(30);
      timers.push(setTimeout(work, 20));
    };
    work();
  }
}
function stop() {
  for (const timer of timers) clearTimeout(timer);
  timers = [];
}

/** Compare painted pixels' source, the accessible DOM and the store. */
function agreement() {
  const live = snapshot(store, view, OVERSCAN);
  const painted = painter === "dom" ? null : ledger.latest();
  const layer = table.digest(live);
  return {
    revision: store.revision,
    layerRevision: table.revision,
    paintedRevision: painted === null ? table.revision : painted.snap.revision,
    layer,
    painted: painted === null ? layer : painted.digest,
    agree: table.revision === store.revision && (painted === null || (painted.snap.revision === store.revision && painted.digest === layer)),
  };
}

const failedPoint = (snap) => {
  const rows = visibleRows(snap);
  const picks = rows.flatMap((row, i) => (canRerun(row) ? [{ row, i }] : []));
  return picks.map(({ row, i }) => {
    const y = (snap.first + snap.visible[0] + i) * ROW_H - snap.scrollTop;
    return { key: row.key, serial: row.serial, x: COLUMNS.action + 45, y: 40 + y + ROW_H / 2, selected: row.key === view.selected };
  }).filter(({ y }) => y > 64 && y < 700);
};

window.pilot = {
  /** When this page or its worker finished drawing the frame that carries `marker`. */
  drawnAt: (marker) => ledger.firstWith(marker)?.at ?? null,
  start, stop, log, agreement, store, view,
  targets: () => failedPoint(painter === "dom" ? current : (ledger.latest()?.snap ?? current)),
  killWorker: () => { worker.terminate(); worker.onerror(); },
  painter: () => painter,
};
flush();
document.documentElement.dataset.ready = "true";
