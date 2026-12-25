// Paints the newest snapshot once per frame. Superseded snapshots are reported
// as skipped, so the page always knows which one the person could have seen.
import { paint } from "./paint.mjs";

let ctx;
let size;
let pending = null;
let scheduled = false;

const draw = () => {
  scheduled = false;
  const job = pending;
  pending = null;
  if (job === null) return;
  const painted = paint(ctx, job.snap, size);
  const now = () => performance.timeOrigin + performance.now();
  self.postMessage({ type: "painted", frame: job.frame, digest: painted, at: now() });
  self.requestAnimationFrame(() => self.requestAnimationFrame(() => self.postMessage({ type: "shown", frame: job.frame, at: now() })));
};

self.onmessage = ({ data }) => {
  if (data.type === "init") {
    size = data.size;
    data.canvas.width = size.width * size.dpr;
    data.canvas.height = size.height * size.dpr;
    ctx = data.canvas.getContext("2d", { alpha: false });
    return;
  }
  if (pending !== null) self.postMessage({ type: "skipped", frame: pending.frame });
  pending = data;
  if (!scheduled) {
    scheduled = true;
    // `lag` is a fault: it stands in for a worker that has fallen behind.
    if (size.lag > 0) setTimeout(draw, size.lag);
    else self.requestAnimationFrame(draw);
  }
};
