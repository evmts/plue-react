// The accessible table. It is the visible view in the DOM variant, and the
// native accessibility layer over the pixels in both canvas variants. Rows are
// keyed and never reused, so focus and an assistive action keep their identity.
import { ROW_H, actionLabel, canRerun, digest, statusWord } from "./model.mjs";
import { CODE } from "./paint.mjs";

const cell = (row, name) => {
  const node = document.createElement("span");
  node.setAttribute("role", "cell");
  node.className = `c-${name}`;
  row.append(node);
  return node;
};
const text = (node, value) => {
  if (node.firstChild === null) node.append(value);
  else if (node.firstChild.data !== value) node.firstChild.data = value;
};

export function createSemanticTable(root, { codes }) {
  const nodes = new Map();
  let total = -1;
  const make = (row) => {
    const node = document.createElement("div");
    node.setAttribute("role", "row");
    node.className = `row ${row.kind}`;
    node.dataset.key = row.key;
    const entry = { node, row: null, index: -1, button: null };
    for (const name of ["name", "status", "attempt", "duration", "detail", "action"]) entry[name] = cell(node, name);
    if (codes) {
      const code = document.createElement("i");
      code.className = "code";
      code.setAttribute("aria-hidden", "true");
      const stops = Array.from({ length: CODE.bits }, (_, bit) => `${(row.serial >> bit) & 1 ? "#000" : "#fff"} ${bit * CODE.size}px ${(bit + 1) * CODE.size}px`);
      code.style.background = `linear-gradient(90deg, ${stops.join(",")})`;
      node.append(code);
    }
    return entry;
  };
  const update = (entry, row) => {
    if (entry.row === row) return;
    entry.row = row;
    text(entry.name, row.name);
    text(entry.status, statusWord(row));
    entry.status.dataset.tone = statusWord(row);
    text(entry.attempt, row.kind === "check" ? `#${row.attempt}` : "");
    text(entry.duration, row.kind === "check" ? `${row.duration}s` : "");
    text(entry.detail, row.detail);
    const wanted = canRerun(row) || row.requested;
    if (wanted && entry.button === null) {
      entry.button = document.createElement("button");
      entry.button.type = "button";
      entry.button.textContent = "Rerun";
      entry.action.append(entry.button);
    }
    if (entry.button !== null) {
      // A focused control stays in place and says why it does nothing.
      if (!wanted && document.activeElement !== entry.button) {
        entry.button.remove();
        entry.button = null;
        return;
      }
      entry.button.setAttribute("aria-label", row.requested ? `Rerun requested: ${row.name} on ${row.branch}` : actionLabel(row));
      entry.button.dataset.attempt = row.attempt;
      if (canRerun(row)) entry.button.removeAttribute("aria-disabled");
      else entry.button.setAttribute("aria-disabled", "true");
    }
  };
  const table = {
    revision: 0,
    sync(snap, pinned) {
      if (snap.total !== total) {
        total = snap.total;
        root.style.height = `${total * ROW_H}px`;
        root.setAttribute("aria-rowcount", String(total));
      }
      const wanted = new Map(snap.rows.map((row, i) => [row.key, { row, index: snap.first + i }]));
      if (pinned !== null && !wanted.has(pinned.row.key)) wanted.set(pinned.row.key, pinned);
      for (const [key, entry] of nodes) {
        if (!wanted.has(key)) {
          entry.node.remove();
          nodes.delete(key);
        }
      }
      // DOM order is reading order. Insert only what is new or out of place.
      const ordered = [...wanted.values()].sort((a, b) => a.index - b.index);
      let cursor = root.firstElementChild;
      for (const { row, index } of ordered) {
        let entry = nodes.get(row.key);
        if (entry === undefined) {
          entry = make(row);
          nodes.set(row.key, entry);
        }
        update(entry, row);
        if (entry.index !== index) {
          entry.index = index;
          entry.node.style.top = `${index * ROW_H}px`;
          entry.node.setAttribute("aria-rowindex", String(index + 1));
        }
        const selected = String(row.key === snap.selected);
        if (entry.node.dataset.selected !== selected) entry.node.dataset.selected = selected;
        if (entry.node === cursor) cursor = cursor.nextElementSibling;
        else root.insertBefore(entry.node, cursor);
      }
      table.revision = snap.revision;
      root.dataset.revision = String(snap.revision);
    },
    button: (key) => nodes.get(key)?.button ?? null,
    /** Read back from the live DOM, not from the snapshot that produced it. */
    digest(snap) {
      const from = snap.first + snap.visible[0];
      const to = snap.first + snap.visible[1];
      const lines = [];
      for (const node of root.children) {
        const index = Number(node.getAttribute("aria-rowindex")) - 1;
        if (index < from || index >= to) continue;
        const read = (name) => node.querySelector(`.c-${name}`).textContent;
        const attempt = read("attempt").slice(1) || "0";
        const duration = read("duration").slice(0, -1) || "0";
        lines.push(`${node.dataset.key}|${read("name")}|${read("status")}|${attempt}|${duration}|${read("detail")}`);
      }
      return digest(lines);
    },
  };
  return table;
}
