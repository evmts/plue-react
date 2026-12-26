// The one painter. The main thread and the worker both call it.
import { ROW_H, canRerun, digest, rowText, statusWord, visibleRows } from "./model.mjs";

export const COLUMNS = { name: 90, status: 420, attempt: 520, duration: 600, detail: 690, action: 860, actionWidth: 90 };
export const MARKER = { bits: 9, size: 10 };
export const CODE = { bits: 14, size: 5, x: 4 };
const TONES = { failed: "#b3261e", running: "#1f5fa8", passed: "#2c6e49", requested: "#7a5200" };

export function paint(ctx, snap, { width, height, dpr, codes }) {
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.fillStyle = "#fffdf8";
  ctx.fillRect(0, 0, width, height);
  ctx.textBaseline = "middle";
  const [from, to] = snap.visible;
  for (let i = from; i < to; i++) {
    const row = snap.rows[i];
    const y = (snap.first + i) * ROW_H - snap.scrollTop;
    const mid = y + ROW_H / 2;
    if (row.key === snap.selected) {
      ctx.fillStyle = "#dff1ee";
      ctx.fillRect(0, y, width, ROW_H);
    }
    ctx.fillStyle = "#e7e2d6";
    ctx.fillRect(0, y + ROW_H - 1, width, 1);
    if (codes) {
      for (let bit = 0; bit < CODE.bits; bit++) {
        ctx.fillStyle = (row.serial >> bit) & 1 ? "#000" : "#fff";
        ctx.fillRect(CODE.x + bit * CODE.size, y + 4, CODE.size, ROW_H - 8);
      }
    }
    ctx.fillStyle = "#22201b";
    ctx.font = row.kind === "branch" ? "600 13px sans-serif" : "13px sans-serif";
    ctx.fillText(row.name, COLUMNS.name + (row.kind === "check" ? 16 : 0), mid);
    ctx.font = "13px sans-serif";
    if (row.kind === "check") {
      const word = statusWord(row);
      ctx.fillStyle = TONES[word];
      ctx.fillText(word, COLUMNS.status, mid);
      ctx.fillStyle = "#22201b";
      ctx.fillText(`#${row.attempt}`, COLUMNS.attempt, mid);
      ctx.fillText(`${row.duration}s`, COLUMNS.duration, mid);
    }
    ctx.fillText(row.detail, COLUMNS.detail, mid);
    if (canRerun(row)) {
      ctx.fillStyle = "#0f766e";
      ctx.fillRect(COLUMNS.action, y + 2, COLUMNS.actionWidth, ROW_H - 5);
      ctx.fillStyle = "#fff";
      ctx.fillText("Rerun", COLUMNS.action + 24, mid);
    }
    if (row.key === snap.focused) {
      ctx.strokeStyle = "#111";
      ctx.lineWidth = 2;
      ctx.strokeRect(COLUMNS.action - 2, y + 1, COLUMNS.actionWidth + 4, ROW_H - 3);
    }
  }
  for (let bit = 0; bit < MARKER.bits; bit++) {
    ctx.fillStyle = (snap.marker >> bit) & 1 ? "#000" : "#fff";
    ctx.fillRect(width - (bit + 1) * MARKER.size, 0, MARKER.size, MARKER.size);
  }
  return digest(visibleRows(snap).map(rowText));
}
