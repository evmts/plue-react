/** The list's look, on the app's own tokens, with fallbacks for a page that has none. */
export const styles = `
.live-list {
  --live-line: var(--border, light-dark(#e4dfd5, #3a362f));
  --live-quiet: var(--text-muted, light-dark(#665f54, #b7b0a5));
  color: var(--text, light-dark(#211d18, #f2ede4));
  background: var(--surface, light-dark(#fffefa, #1b1916));
  display: flex; flex-direction: column; gap: 0.6rem; min-height: 0; height: 100%;
  font: 0.875rem/1.3 system-ui, sans-serif;
}
.live-bar { display: flex; align-items: baseline; gap: 0.6rem; }
.live-title { margin: 0; font-size: 1.05rem; }
.live-origin, .live-size, .live-counts { color: var(--live-quiet); font-variant-numeric: tabular-nums; }
.live-counts { display: flex; flex-wrap: wrap; gap: 0.3rem 1rem; margin: 0; }
.live-controls { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem; }
.live-controls input, .live-controls select {
  font: inherit; color: inherit; background: transparent; border: 1px solid var(--live-quiet); border-radius: 6px;
  padding: 0.3rem 0.5rem; min-height: 2rem; box-sizing: border-box;
}
.live-controls option { color: CanvasText; background: Canvas; }
.live-status { position: absolute; width: 1px; height: 1px; margin: 0; overflow: hidden; clip-path: inset(50%); }
.live-scroll { flex: 1; min-height: 0; overflow: auto; overflow-anchor: none; border-top: 1px solid var(--live-line); }
.live-grid { position: relative; min-width: 44rem; }
.live-body { position: relative; }
.live-row {
  display: grid; grid-template-columns: var(--tracks);
  align-items: center; gap: 0 0.75rem; height: 2.25rem; padding: 0 0.6rem; box-sizing: border-box;
  border-bottom: 1px solid var(--live-line);
}
.live-body > .live-row { position: absolute; inset: 0 0 auto; }
.live-head { position: sticky; top: 0; z-index: 1; background: inherit; font-weight: 600; }
.live-grid > div:first-child {
  position: sticky; top: 0; z-index: 1; background: var(--surface, light-dark(#fffefa, #1b1916));
}
.live-head button {
  font: inherit; color: inherit; background: none; border: 0; padding: 0.3rem 0; cursor: pointer; text-align: inherit;
}
.live-head [aria-sort="ascending"] button::after { content: " \\2191"; }
.live-head [aria-sort="descending"] button::after { content: " \\2193"; }
.live-cell { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-variant-numeric: tabular-nums; }
.live-cell[data-align="end"] { text-align: end; }
.live-group { grid-template-columns: 1fr; font-weight: 600; cursor: pointer; }
.live-group .live-cell::before { content: "\\25B8"; display: inline-block; width: 1.1rem; }
.live-group[aria-expanded="true"] .live-cell::before { content: "\\25BE"; }
.live-group-size { color: var(--live-quiet); margin-inline-start: 0.5rem; font-weight: 400; }
.live-tone[data-tone="ok"] { color: var(--success, light-dark(#1d6b3a, #7ddc9b)); }
.live-tone[data-tone="warn"] { color: var(--warning, light-dark(#8c5a08, #f0b95b)); }
.live-tone[data-tone="bad"] { color: var(--destructive, light-dark(#b3261e, #ff9a91)); }
.live-tone[data-tone="run"] { color: var(--accent, light-dark(#1d4ed8, #9db8ff)); }
.live-tone[data-tone="muted"] { color: var(--live-quiet); }
.live-empty { padding: 2rem; text-align: center; color: var(--live-quiet); }
.live-list :focus-visible { outline: 2px solid var(--ring, light-dark(#1d4ed8, #9db8ff)); outline-offset: -2px; }
`
