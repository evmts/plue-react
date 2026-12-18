import type { R2PublishManifest } from "../../harness/r2-sync.ts"
import type { DemoCatalog } from "../../harness/schema.ts"
import type { VerificationMatrix } from "../../harness/verification-matrix.ts"

/**
 * Complete self-contained data bundle embedded into the Release Review App
 * so `index.html` opens instantaneously both over `file://` and when hosted on
 * Cloudflare R2 / Workers.
 *
 * @since 1.0.0
 */
export interface ReviewAppBundleData {
  readonly builtAt: string
  readonly catalog: DemoCatalog
  readonly matrix: VerificationMatrix
  readonly r2Manifest: R2PublishManifest | null
  readonly vttByDemoId: Readonly<Record<string, string>>
  readonly mediaBasePath: string
}

const escapeScriptJson = (value: unknown): string =>
  JSON.stringify(value)
    .replaceAll("<", "\\u003c")
    .replaceAll(">", "\\u003e")
    .replaceAll("&", "\\u0026")
    .replaceAll("\u2028", "\\u2028")
    .replaceAll("\u2029", "\\u2029")

const APP_STYLES = `
:root {
  --bg-0: #090b10;
  --bg-1: #0f131b;
  --bg-2: #151b26;
  --bg-3: #1c2433;
  --border: rgba(148, 163, 184, 0.16);
  --border-strong: rgba(148, 163, 184, 0.30);
  --text-0: #f8fafc;
  --text-1: #cbd5e1;
  --text-2: #94a3b8;
  --text-3: #64748b;
  --accent: #60a5fa;
  --accent-soft: rgba(96, 165, 250, 0.14);
  --purple: #a78bfa;
  --pass: #34d399;
  --pass-bg: rgba(52, 211, 153, 0.12);
  --partial: #fbbf24;
  --partial-bg: rgba(251, 191, 36, 0.12);
  --gap: #f87171;
  --gap-bg: rgba(248, 113, 113, 0.13);
  --radius-sm: 8px;
  --radius-md: 12px;
  --radius-lg: 16px;
  --mono: ui-monospace, "SF Mono", "JetBrains Mono", Menlo, Monaco, Consolas, monospace;
  --sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, sans-serif;
}

* { box-sizing: border-box; }

html, body {
  margin: 0;
  padding: 0;
  background: var(--bg-0);
  color: var(--text-0);
  font-family: var(--sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}

a { color: var(--accent); text-decoration: none; }
a:hover { text-decoration: underline; }

button {
  font-family: inherit;
  cursor: pointer;
  border: 1px solid var(--border);
  background: var(--bg-2);
  color: var(--text-0);
  border-radius: var(--radius-sm);
  padding: 6px 10px;
  font-size: 12.5px;
  transition: background 0.15s ease, border-color 0.15s ease, transform 0.1s ease;
}

button:hover {
  background: var(--bg-3);
  border-color: var(--border-strong);
}

button.primary {
  background: linear-gradient(135deg, #2563eb, #4f46e5);
  border-color: rgba(147, 197, 253, 0.35);
  color: #fff;
  font-weight: 600;
}

button.primary:hover {
  filter: brightness(1.08);
}

button.reviewed-on {
  background: var(--pass-bg);
  border-color: rgba(52, 211, 153, 0.55);
  color: var(--pass);
  font-weight: 600;
}

.app-shell {
  min-height: 100vh;
  display: flex;
  flex-direction: column;
}

/* Top Release Readiness Bar */
.topbar {
  position: sticky;
  top: 0;
  z-index: 40;
  background: rgba(9, 11, 16, 0.90);
  backdrop-filter: blur(14px);
  border-bottom: 1px solid var(--border);
  padding: 12px 20px;
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.topbar-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.brand {
  display: flex;
  align-items: center;
  gap: 10px;
}

.brand-mark {
  width: 30px;
  height: 30px;
  border-radius: 9px;
  background: linear-gradient(135deg, #3b82f6, #8b5cf6);
  display: grid;
  place-items: center;
  font-weight: 800;
  font-size: 15px;
  color: #fff;
  box-shadow: 0 0 20px rgba(99, 102, 241, 0.35);
}

.brand-title {
  font-weight: 700;
  font-size: 15px;
  letter-spacing: -0.01em;
}

.brand-sub {
  font-size: 12px;
  color: var(--text-2);
  font-family: var(--mono);
}

.gate-pill {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  border: 1px solid transparent;
}

.gate-blocked { background: var(--gap-bg); color: var(--gap); border-color: rgba(248, 113, 113, 0.35); }
.gate-attention { background: var(--partial-bg); color: var(--partial); border-color: rgba(251, 191, 36, 0.35); }
.gate-ready { background: var(--pass-bg); color: var(--pass); border-color: rgba(52, 211, 153, 0.35); }

.kpi-strip {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.kpi-chip {
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 4px 10px;
  font-size: 12px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.kpi-chip strong { font-family: var(--mono); color: var(--text-0); }
.kpi-chip span { color: var(--text-2); }

.pillar-rollup-strip {
  display: grid;
  grid-template-columns: repeat(6, minmax(0, 1fr));
  gap: 8px;
}

.pillar-rollup-card {
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  display: flex;
  flex-direction: column;
  gap: 5px;
  text-align: left;
}

.pillar-rollup-card.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

.pillar-rollup-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 11.5px;
  font-weight: 600;
}

.pillar-rollup-counts {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-2);
}

.bar-track {
  height: 5px;
  width: 100%;
  border-radius: 999px;
  background: var(--bg-3);
  overflow: hidden;
  display: flex;
}

.bar-pass { background: var(--pass); }
.bar-partial { background: var(--partial); }
.bar-gap { background: var(--gap); }

/* Filter & Search Bar */
.filter-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.search-wrap {
  position: relative;
  flex: 1;
  min-width: 240px;
  max-width: 420px;
}

.search-input {
  width: 100%;
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  color: var(--text-0);
  padding: 7px 34px 7px 11px;
  font-size: 13px;
  outline: none;
}

.search-input:focus {
  border-color: var(--accent);
  box-shadow: 0 0 0 2px rgba(96, 165, 250, 0.2);
}

.search-kbd {
  position: absolute;
  right: 8px;
  top: 50%;
  transform: translateY(-50%);
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-3);
  border: 1px solid var(--border);
  border-radius: 4px;
  padding: 0 5px;
}

.filter-pills {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.pill {
  padding: 5px 10px;
  border-radius: 999px;
  font-size: 12px;
  background: var(--bg-1);
  border: 1px solid var(--border);
  color: var(--text-1);
}

.pill.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: #dbeafe;
  font-weight: 600;
}

/* Main 2-column Workspace */
.workspace {
  display: grid;
  grid-template-columns: 360px minmax(0, 1fr);
  flex: 1;
  min-height: 0;
}

.sidebar {
  border-right: 1px solid var(--border);
  background: var(--bg-1);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  max-height: calc(100vh - 165px);
  overflow-y: auto;
}

.sidebar-section-title {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--text-3);
  font-weight: 700;
  margin: 0 0 6px;
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.quick-videos {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.quick-video-btn {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  background: linear-gradient(135deg, rgba(37, 99, 235, 0.14), rgba(139, 92, 246, 0.10));
  border-color: rgba(96, 165, 250, 0.28);
  text-align: left;
  width: 100%;
}

.quick-video-btn.selected {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px rgba(96, 165, 250, 0.4);
}

.flow-list {
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.flow-card {
  width: 100%;
  text-align: left;
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 10px 11px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.flow-card.selected {
  border-color: var(--accent);
  background: linear-gradient(180deg, rgba(96, 165, 250, 0.12), rgba(21, 27, 38, 0.96));
}

.flow-card-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 8px;
}

.flow-card-title {
  font-weight: 600;
  font-size: 13px;
  color: var(--text-0);
  line-height: 1.3;
}

.flow-card-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 11px;
  color: var(--text-2);
  font-family: var(--mono);
}

.pillar-dots {
  display: inline-flex;
  gap: 4px;
  align-items: center;
}

.dot {
  width: 18px;
  height: 18px;
  border-radius: 5px;
  display: grid;
  place-items: center;
  font-family: var(--mono);
  font-size: 10px;
  font-weight: 700;
}

.dot-pass { background: var(--pass-bg); color: var(--pass); border: 1px solid rgba(52, 211, 153, 0.35); }
.dot-partial { background: var(--partial-bg); color: var(--partial); border: 1px solid rgba(251, 191, 36, 0.35); }
.dot-gap { background: var(--gap-bg); color: var(--gap); border: 1px solid rgba(248, 113, 113, 0.35); }

.badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10.5px;
  font-weight: 700;
  font-family: var(--mono);
  text-transform: uppercase;
  white-space: nowrap;
}

.badge-fresh { background: var(--pass-bg); color: var(--pass); }
.badge-stale { background: var(--partial-bg); color: var(--partial); }
.badge-unrecorded { background: rgba(100, 116, 139, 0.2); color: var(--text-2); }
.badge-p0 { background: var(--gap-bg); color: var(--gap); }
.badge-p1 { background: var(--partial-bg); color: var(--partial); }
.badge-p2 { background: rgba(96, 165, 250, 0.14); color: var(--accent); }
.badge-cat { background: rgba(167, 139, 250, 0.14); color: var(--purple); }

/* Right Main Content */
.main-pane {
  padding: 20px 24px 48px;
  overflow-y: auto;
  max-height: calc(100vh - 165px);
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.panel {
  background: var(--bg-1);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  padding: 16px 18px;
}

.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
  flex-wrap: wrap;
  margin-bottom: 12px;
}

.panel-title {
  margin: 0;
  font-size: 17px;
  font-weight: 700;
  letter-spacing: -0.015em;
}

.panel-sub {
  margin: 4px 0 0;
  color: var(--text-2);
  font-size: 13px;
}

/* Video Theater */
.theater-grid {
  display: grid;
  grid-template-columns: minmax(0, 1.55fr) minmax(300px, 1fr);
  gap: 16px;
  align-items: start;
}

.video-stage {
  background: #05070b;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  overflow: hidden;
}

.video-stage video,
.video-stage img {
  width: 100%;
  display: block;
  max-height: 480px;
  background: #000;
}

.caption-ribbon {
  padding: 10px 14px;
  background: #0b0f17;
  border-top: 1px solid var(--border);
  font-size: 13px;
  color: #e2e8f0;
  min-height: 46px;
  display: flex;
  align-items: center;
  gap: 10px;
}

.caption-time {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--accent);
  background: var(--accent-soft);
  padding: 2px 6px;
  border-radius: 5px;
  flex-shrink: 0;
}

.controls-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.btn-group {
  display: inline-flex;
  gap: 5px;
  flex-wrap: wrap;
  align-items: center;
}

.btn-group button.active {
  background: var(--accent-soft);
  border-color: var(--accent);
  color: #dbeafe;
  font-weight: 600;
}

.chapter-pills {
  display: flex;
  gap: 6px;
  flex-wrap: wrap;
  margin-top: 10px;
}

.chapter-pill {
  font-size: 11.5px;
  padding: 5px 9px;
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.chapter-pill.active {
  background: rgba(167, 139, 250, 0.18);
  border-color: var(--purple);
  color: #ede9fe;
}

/* Code Highlights & Transcript */
.highlight-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.highlight-card {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 11px 12px;
  transition: border-color 0.15s ease;
}

.highlight-card.active {
  border-color: var(--purple);
  box-shadow: 0 0 0 1px rgba(167, 139, 250, 0.35);
}

.highlight-file {
  font-family: var(--mono);
  font-size: 11.5px;
  color: var(--accent);
  word-break: break-all;
}

.highlight-title {
  font-weight: 700;
  font-size: 13px;
  margin: 4px 0 6px;
}

.highlight-kv {
  font-size: 12px;
  color: var(--text-1);
  margin: 4px 0;
}

.highlight-kv strong {
  color: var(--text-0);
}

.transcript-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  max-height: 260px;
  overflow-y: auto;
}

.cue-row {
  text-align: left;
  width: 100%;
  display: flex;
  gap: 9px;
  align-items: flex-start;
  padding: 7px 9px;
  background: var(--bg-2);
}

.cue-row.active {
  border-color: var(--accent);
  background: var(--accent-soft);
}

/* 6-Pillar Matrix Grid */
.pillars-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 10px;
}

.pillar-card {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 7px;
}

.pillar-card-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 8px;
}

.evidence-list {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: 2px;
}

.evidence-item {
  font-family: var(--mono);
  font-size: 11px;
  color: var(--text-2);
  display: flex;
  align-items: center;
  gap: 6px;
  word-break: break-all;
}

.gaps-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
  gap: 10px;
  margin-top: 12px;
}

.gap-card {
  background: rgba(248, 113, 113, 0.06);
  border: 1px solid rgba(248, 113, 113, 0.24);
  border-radius: var(--radius-md);
  padding: 10px 12px;
}

.gap-card.p1 {
  background: rgba(251, 191, 36, 0.06);
  border-color: rgba(251, 191, 36, 0.24);
}

.gap-card.p2 {
  background: rgba(96, 165, 250, 0.06);
  border-color: rgba(96, 165, 250, 0.24);
}

/* Benchmarks Table */
.bench-highlights {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 10px;
  margin-bottom: 14px;
}

.bench-stat-card {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  padding: 11px 13px;
}

.bench-metric {
  font-family: var(--mono);
  font-size: 15px;
  font-weight: 700;
  color: var(--pass);
  margin: 4px 0;
}

.repo-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;
}

.repo-table th,
.repo-table td {
  text-align: left;
  padding: 7px 10px;
  border-bottom: 1px solid var(--border);
}

.repo-table th {
  color: var(--text-2);
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
}

.workroom-strip {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.workroom-chip {
  background: var(--bg-2);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  padding: 7px 10px;
  font-size: 12px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 190px;
  flex: 1;
}

.toast {
  position: fixed;
  bottom: 18px;
  right: 18px;
  background: #1e293b;
  border: 1px solid var(--accent);
  color: #f8fafc;
  padding: 9px 14px;
  border-radius: var(--radius-sm);
  font-size: 12.5px;
  z-index: 100;
  opacity: 0;
  pointer-events: none;
  transition: opacity 0.2s ease;
}

.toast.show { opacity: 1; }

@media (max-width: 1120px) {
  .workspace { grid-template-columns: 1fr; }
  .sidebar, .main-pane { max-height: none; }
  .theater-grid { grid-template-columns: 1fr; }
  .pillars-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .pillar-rollup-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
}

@media (max-width: 680px) {
  .pillars-grid { grid-template-columns: 1fr; }
  .pillar-rollup-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
}
`

const CLIENT_SCRIPT = `
(function () {
  const PILLAR_KEYS = ["A_docs", "B_formal", "C_e2e", "D_unit", "E_bench", "F_fuzz"];
  const PILLAR_META = {
    A_docs: { code: "A", name: "Documented" },
    B_formal: { code: "B", name: "Lean 4 / Formal" },
    C_e2e: { code: "C", name: "End-to-End" },
    D_unit: { code: "D", name: "Unit Tests" },
    E_bench: { code: "E", name: "Benchmarks" },
    F_fuzz: { code: "F", name: "Heavy Fuzz" }
  };

  const CATEGORY_FILTERS = [
    { id: "all", label: "All Flows" },
    { id: "recorded", label: "Recorded Videos" },
    { id: "funnel", label: "Funnel" },
    { id: "code-walkthrough", label: "Code Walkthroughs" },
    { id: "cli", label: "CLI" },
    { id: "ui", label: "UI" },
    { id: "api", label: "API" },
    { id: "blocked", label: "Blocked / Gaps" }
  ];

  const state = {
    data: null,
    search: "",
    category: "all",
    pillarFilter: null,
    selectedFlowId: null,
    selectedDemoId: null,
    mediaMode: "mp4",
    playbackRate: 1,
    captionsOn: true,
    showBenchmarks: false,
    reviewed: {},
    vttBlobUrls: {}
  };

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function fmtTime(sec) {
    const s = Math.max(0, Number(sec) || 0);
    const m = Math.floor(s / 60);
    const r = Math.floor(s % 60);
    return m + ":" + String(r).padStart(2, "0");
  }

  function storageKey(gitSha) {
    return "smithers.releaseReview.v1." + (gitSha || "local");
  }

  function loadReviewed(gitSha) {
    try {
      const raw = localStorage.getItem(storageKey(gitSha));
      return raw ? JSON.parse(raw) : {};
    } catch (_) {
      return {};
    }
  }

  function saveReviewed() {
    if (!state.data) return;
    try {
      localStorage.setItem(storageKey(state.data.matrix.gitSha), JSON.stringify(state.reviewed));
    } catch (_) {}
  }

  let toastTimer = null;
  function showToast(msg) {
    const el = document.getElementById("toast");
    if (!el) return;
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2200);
  }

  function copyText(text, label) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast("Copied " + label)).catch(() => showToast(text));
    } else {
      showToast(text);
    }
  }

  function resolveMediaUrl(demoId, artifactPath) {
    const fileName = String(artifactPath || "").split("/").pop();
    const base = (state.data && state.data.mediaBasePath) || "media";
    return base.replace(/\\/+$/, "") + "/" + demoId + "/" + fileName;
  }

  function getVttUrl(demoId, artifactPath) {
    if (state.vttBlobUrls[demoId]) return state.vttBlobUrls[demoId];
    const inlineVtt = state.data && state.data.vttByDemoId && state.data.vttByDemoId[demoId];
    if (inlineVtt && typeof Blob !== "undefined" && typeof URL !== "undefined") {
      const url = URL.createObjectURL(new Blob([inlineVtt], { type: "text/vtt;charset=utf-8" }));
      state.vttBlobUrls[demoId] = url;
      return url;
    }
    return resolveMediaUrl(demoId, artifactPath);
  }

  function getFilteredFlows() {
    const flows = state.data.matrix.flows;
    const q = state.search.trim().toLowerCase();
    return flows.filter((flow) => {
      if (state.category === "recorded" && flow.linkedDemos.length === 0) return false;
      if (state.category === "blocked" && !flow.gaps.some((g) => g.severity === "P0" || g.severity === "P1")) return false;
      if (["funnel", "code-walkthrough", "cli", "ui", "api"].includes(state.category)) {
        const demoMatchesCat = flow.linkedDemos.some((d) => d.category === state.category);
        if (flow.category !== state.category && !demoMatchesCat) return false;
      }
      if (state.pillarFilter) {
        if (flow.pillars[state.pillarFilter].status === "pass") return false;
      }
      if (q) {
        const hay = [
          flow.id,
          flow.name,
          flow.ownerSurface,
          flow.description,
          flow.lane,
          flow.category,
          ...flow.gaps.map((g) => g.title + " " + g.detail),
          ...flow.linkedDemos.map((d) => d.id + " " + d.title + " " + d.narrationCues.map((c) => c.text).join(" "))
        ].join(" ").toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getActiveFlow(filtered) {
    const all = state.data.matrix.flows;
    const found = filtered.find((f) => f.id === state.selectedFlowId) || all.find((f) => f.id === state.selectedFlowId);
    return found || filtered[0] || all[0];
  }

  function getActiveDemo(flow) {
    if (!flow || !flow.linkedDemos.length) return null;
    return flow.linkedDemos.find((d) => d.id === state.selectedDemoId) || flow.linkedDemos[0];
  }

  function selectFlow(flowId, demoId) {
    state.selectedFlowId = flowId;
    if (demoId) {
      state.selectedDemoId = demoId;
    } else {
      const flow = state.data.matrix.flows.find((f) => f.id === flowId);
      state.selectedDemoId = flow && flow.linkedDemos[0] ? flow.linkedDemos[0].id : null;
    }
    state.mediaMode = "mp4";
    render();
  }

  function toggleReviewed(flowId) {
    if (state.reviewed[flowId]) {
      delete state.reviewed[flowId];
      showToast("Unmarked " + flowId);
    } else {
      state.reviewed[flowId] = { reviewedAt: new Date().toISOString() };
      showToast("Marked " + flowId + " reviewed for release");
    }
    saveReviewed();
    render();
  }

  function exportSignOff() {
    const m = state.data.matrix;
    const payload = {
      exportedAt: new Date().toISOString(),
      gitSha: m.gitSha,
      releaseGate: m.summary.releaseGate,
      overallScorePct: m.summary.overallScorePct,
      reviewedCount: Object.keys(state.reviewed).length,
      totalFlows: m.flows.length,
      reviewedFlows: state.reviewed
    };
    const blob = new Blob([JSON.stringify(payload, null, 2) + "\\n"], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "smithers-release-signoff-" + String(m.gitSha || "local").slice(0, 10) + ".json";
    a.click();
    showToast("Exported release sign-off JSON");
  }

  function wireVideoSync(demo) {
    const video = document.getElementById("theater-video");
    if (!video || !demo) return;
    video.playbackRate = state.playbackRate;
    const updateTrackMode = () => {
      if (video.textTracks && video.textTracks.length > 0) {
        video.textTracks[0].mode = state.captionsOn ? "showing" : "hidden";
      }
    };
    video.addEventListener("loadedmetadata", updateTrackMode);
    updateTrackMode();

    const syncUi = () => {
      const t = video.currentTime || 0;
      const cueIdx = demo.narrationCues.findIndex((c) => t >= c.startSeconds - 0.15 && t <= c.endSeconds + 0.35);
      const activeCue = cueIdx >= 0 ? demo.narrationCues[cueIdx] : demo.narrationCues[0];
      const ribbonTime = document.getElementById("caption-time");
      const ribbonText = document.getElementById("caption-text");
      if (ribbonTime && ribbonText && activeCue) {
        ribbonTime.textContent = fmtTime(t);
        ribbonText.textContent = activeCue.text;
      }
      document.querySelectorAll("[data-cue-id]").forEach((el) => {
        const isMatch = activeCue && el.getAttribute("data-cue-id") === activeCue.id;
        el.classList.toggle("active", Boolean(isMatch));
      });
    };

    video.addEventListener("timeupdate", syncUi);
    syncUi();
  }

  function seekVideo(seconds) {
    const video = document.getElementById("theater-video");
    if (!video) return;
    video.currentTime = Math.max(0, Number(seconds) || 0);
    video.play().catch(() => {});
  }

  function renderTopbar(matrix) {
    const s = matrix.summary;
    const gateClass = s.releaseGate.status === "ready" ? "gate-ready" : s.releaseGate.status === "attention" ? "gate-attention" : "gate-blocked";
    const reviewedCount = Object.keys(state.reviewed).length;

    const rollupCards = PILLAR_KEYS.map((key) => {
      const r = s.pillarRollup[key];
      const total = r.pass + r.partial + r.gap || 1;
      const pPct = (r.pass / total) * 100;
      const partPct = (r.partial / total) * 100;
      const gPct = (r.gap / total) * 100;
      const active = state.pillarFilter === key ? " active" : "";
      return (
        '<button class="pillar-rollup-card' + active + '" data-pillar-filter="' + key + '" title="Filter flows with gaps/partials in ' + esc(PILLAR_META[key].name) + '">' +
          '<div class="pillar-rollup-head">' +
            '<span>' + PILLAR_META[key].code + ' · ' + esc(PILLAR_META[key].name) + '</span>' +
            '<span class="pillar-rollup-counts">' + r.pass + '✓ ' + r.partial + '~ ' + r.gap + '✗</span>' +
          '</div>' +
          '<div class="bar-track">' +
            '<div class="bar-pass" style="width:' + pPct + '%"></div>' +
            '<div class="bar-partial" style="width:' + partPct + '%"></div>' +
            '<div class="bar-gap" style="width:' + gPct + '%"></div>' +
          '</div>' +
        '</button>'
      );
    }).join("");

    const filterPills = CATEGORY_FILTERS.map((cat) => {
      const active = state.category === cat.id ? " active" : "";
      return '<button class="pill' + active + '" data-cat="' + cat.id + '">' + esc(cat.label) + '</button>';
    }).join("");

    return (
      '<header class="topbar">' +
        '<div class="topbar-row">' +
          '<div class="brand">' +
            '<div class="brand-mark">S</div>' +
            '<div>' +
              '<div class="brand-title">Smithers Release Review Studio</div>' +
              '<div class="brand-sub">SHA ' + esc(String(matrix.gitSha).slice(0, 10)) + ' · Audit ' + esc(matrix.auditBaselineSha) + ' · ' + s.repoEvidence.verifiedPaths + '/' + s.repoEvidence.totalDeclaredPaths + ' paths verified</div>' +
            '</div>' +
            '<span class="gate-pill ' + gateClass + '">' + esc(s.releaseGate.status) + ' · ' + s.releaseGate.p0Gaps + ' P0 / ' + s.releaseGate.p1Gaps + ' P1</span>' +
          '</div>' +
          '<div class="kpi-strip">' +
            '<div class="kpi-chip"><strong>' + s.overallScorePct + '%</strong><span>6-Pillar Maturity</span></div>' +
            '<div class="kpi-chip"><strong>' + s.demoCoverage.recordedDemos + '</strong><span>Videos (' + s.demoCoverage.freshDemos + ' fresh / ' + s.demoCoverage.staleDemos + ' stale)</span></div>' +
            '<div class="kpi-chip"><strong>' + reviewedCount + '/' + s.totalFlows + '</strong><span>Reviewed</span></div>' +
            '<button id="btn-bench-toggle" class="' + (state.showBenchmarks ? "primary" : "") + '">18-Repo Benchmarks</button>' +
            '<button id="btn-export-signoff" class="primary">Export Sign-Off JSON</button>' +
          '</div>' +
        '</div>' +
        '<div class="pillar-rollup-strip">' + rollupCards + '</div>' +
        '<div class="filter-bar">' +
          '<div class="search-wrap">' +
            '<input id="search-input" class="search-input" type="search" placeholder="Search flows, videos, transcripts, files, gaps..." value="' + esc(state.search) + '" />' +
            '<span class="search-kbd">/</span>' +
          '</div>' +
          '<div class="filter-pills">' + filterPills + '</div>' +
          (state.pillarFilter ? '<button id="btn-clear-pillar" class="pill active">Clear Pillar Filter: ' + PILLAR_META[state.pillarFilter].code + ' ×</button>' : '') +
        '</div>' +
      '</header>'
    );
  }

  function renderSidebar(matrix, filtered, activeFlow, activeDemo) {
    const recordedDemos = [];
    for (const flow of matrix.flows) {
      for (const demo of flow.linkedDemos) {
        recordedDemos.push({ flowId: flow.id, demo });
      }
    }

    const quickVideosHtml = recordedDemos.map(({ flowId, demo }) => {
      const selected = activeDemo && activeDemo.id === demo.id ? " selected" : "";
      const freshClass = demo.freshness === "fresh" ? "badge-fresh" : "badge-stale";
      return (
        '<button class="quick-video-btn' + selected + '" data-select-flow="' + esc(flowId) + '" data-select-demo="' + esc(demo.id) + '">' +
          '<div>' +
            '<div style="font-weight:700;font-size:12.5px">▶ ' + esc(demo.id) + '</div>' +
            '<div style="font-size:11px;color:var(--text-2)">' + esc(demo.adapter) + ' · ' + fmtTime(demo.durationSeconds) + '</div>' +
          '</div>' +
          '<span class="badge ' + freshClass + '">' + esc(demo.freshness) + '</span>' +
        '</button>'
      );
    }).join("");

    const flowsHtml = filtered.map((flow) => {
      const selected = activeFlow && activeFlow.id === flow.id ? " selected" : "";
      const isReviewed = Boolean(state.reviewed[flow.id]);
      const p0Count = flow.gaps.filter((g) => g.severity === "P0").length;
      const dots = PILLAR_KEYS.map((k) => {
        const st = flow.pillars[k].status;
        return '<span class="dot dot-' + st + '" title="' + PILLAR_META[k].code + ': ' + esc(PILLAR_META[k].name) + ' (' + st + ')">' + PILLAR_META[k].code + '</span>';
      }).join("");
      const videoBadge = flow.linkedDemos.length > 0
        ? '<span class="badge ' + (flow.linkedDemos.some((d) => d.freshness === "fresh") ? "badge-fresh" : "badge-stale") + '">' + flow.linkedDemos.length + ' video' + (flow.linkedDemos.length > 1 ? "s" : "") + '</span>'
        : '<span class="badge badge-unrecorded">planned</span>';

      return (
        '<button class="flow-card' + selected + '" data-select-flow="' + esc(flow.id) + '">' +
          '<div class="flow-card-top">' +
            '<div class="flow-card-title">' + (isReviewed ? "✅ " : "") + esc(flow.name) + '</div>' +
          '</div>' +
          '<div class="flow-card-meta">' +
            '<div class="pillar-dots">' + dots + '</div>' +
            '<div style="display:flex;gap:5px;align-items:center">' +
              (p0Count > 0 ? '<span class="badge badge-p0">' + p0Count + ' P0</span>' : '') +
              videoBadge +
            '</div>' +
          '</div>' +
        '</button>'
      );
    }).join("");

    return (
      '<aside class="sidebar">' +
        '<div>' +
          '<div class="sidebar-section-title"><span>Ready-to-Play Narrated Demos</span><span>' + recordedDemos.length + '</span></div>' +
          '<div class="quick-videos">' + (quickVideosHtml || '<div style="color:var(--text-3);font-size:12px">No videos recorded yet.</div>') + '</div>' +
        '</div>' +
        '<div>' +
          '<div class="sidebar-section-title"><span>End-User Flows & Subsystems</span><span>' + filtered.length + '/' + matrix.flows.length + '</span></div>' +
          '<div class="flow-list">' + (flowsHtml || '<div style="color:var(--text-3);font-size:12px">No flows match your filter.</div>') + '</div>' +
        '</div>' +
      '</aside>'
    );
  }

  function renderTheater(flow, demo) {
    const isReviewed = Boolean(state.reviewed[flow.id]);
    const demoTabs = flow.linkedDemos.length > 1
      ? '<div class="btn-group" style="margin-bottom:10px">' +
          flow.linkedDemos.map((d) => {
            const active = demo && demo.id === d.id ? " active" : "";
            return '<button class="' + active + '" data-select-flow="' + esc(flow.id) + '" data-select-demo="' + esc(d.id) + '">▶ ' + esc(d.id) + ' (' + esc(d.freshness) + ')</button>';
          }).join("") +
        '</div>'
      : "";

    let theaterBody = "";
    if (demo && demo.artifacts) {
      const mp4Url = resolveMediaUrl(demo.id, demo.artifacts.mp4);
      const gifUrl = resolveMediaUrl(demo.id, demo.artifacts.gif);
      const posterUrl = resolveMediaUrl(demo.id, demo.artifacts.posterPng);
      const vttUrl = getVttUrl(demo.id, demo.artifacts.vtt);
      const freshClass = demo.freshness === "fresh" ? "badge-fresh" : "badge-stale";

      const stageMedia = state.mediaMode === "mp4"
        ? '<video id="theater-video" controls playsinline preload="metadata" poster="' + esc(posterUrl) + '">' +
            '<source src="' + esc(mp4Url) + '" type="video/mp4" />' +
            '<track kind="captions" srclang="en" label="English Narration" src="' + esc(vttUrl) + '" default />' +
          '</video>'
        : state.mediaMode === "gif"
        ? '<img src="' + esc(gifUrl) + '" alt="' + esc(demo.title) + ' GIF preview" />'
        : '<img src="' + esc(posterUrl) + '" alt="' + esc(demo.title) + ' poster frame" />';

      const chaptersHtml = demo.narrationCues.map((cue, idx) => (
        '<button class="chapter-pill" data-seek="' + cue.startSeconds + '" data-cue-id="' + esc(cue.id) + '">' +
          '<span style="font-family:var(--mono);color:var(--accent)">' + (idx + 1) + '. ' + fmtTime(cue.startSeconds) + '</span>' +
          '<span>' + esc(cue.id) + '</span>' +
        '</button>'
      )).join("");

      const highlightsHtml = demo.codeHighlights.length > 0
        ? demo.codeHighlights.map((h) => (
            '<div class="highlight-card" ' + (h.cueId ? 'data-cue-id="' + esc(h.cueId) + '"' : '') + '>' +
              '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px">' +
                '<span class="highlight-file">' + esc(h.file) + ':' + h.startLine + '-' + h.endLine + '</span>' +
                (h.startSeconds != null ? '<button style="padding:2px 7px;font-size:11px" data-seek="' + h.startSeconds + '">Jump ' + fmtTime(h.startSeconds) + '</button>' : '') +
              '</div>' +
              '<div class="highlight-title">' + esc(h.title) + (h.badge ? ' <span class="badge badge-cat">' + esc(h.badge) + '</span>' : '') + '</div>' +
              (h.what ? '<div class="highlight-kv"><strong>What:</strong> ' + esc(h.what) + '</div>' : '') +
              (h.why ? '<div class="highlight-kv"><strong>Why:</strong> ' + esc(h.why) + '</div>' : '') +
            '</div>'
          )).join("")
        : '<div style="color:var(--text-2);font-size:12.5px;padding:8px 0">Live terminal/UI recording — no static code-walkthrough slices attached. Switch to <strong>ci-cli-walkthrough</strong> to inspect synchronized code highlights.</div>';

      const transcriptHtml = demo.narrationCues.map((cue) => (
        '<button class="cue-row" data-seek="' + cue.startSeconds + '" data-cue-id="' + esc(cue.id) + '">' +
          '<span class="caption-time">' + fmtTime(cue.startSeconds) + '</span>' +
          '<span style="font-size:12px;color:var(--text-1)">' + esc(cue.text) + '</span>' +
        '</button>'
      )).join("");

      const r2Obj = state.data.r2Manifest
        ? state.data.r2Manifest.objects.find((o) => o.localPath === demo.artifacts.mp4)
        : null;

      theaterBody =
        demoTabs +
        '<div class="theater-grid">' +
          '<div>' +
            '<div class="video-stage">' +
              stageMedia +
              '<div class="caption-ribbon">' +
                '<span id="caption-time" class="caption-time">0:00</span>' +
                '<span id="caption-text">' + esc(demo.narrationCues[0] ? demo.narrationCues[0].text : demo.title) + '</span>' +
              '</div>' +
            '</div>' +
            '<div class="controls-bar">' +
              '<div class="btn-group">' +
                '<button class="' + (state.mediaMode === "mp4" ? "active" : "") + '" data-media-mode="mp4">MP4 Video</button>' +
                '<button class="' + (state.mediaMode === "gif" ? "active" : "") + '" data-media-mode="gif">GIF Loop</button>' +
                '<button class="' + (state.mediaMode === "poster" ? "active" : "") + '" data-media-mode="poster">Poster</button>' +
                '<button id="btn-toggle-cc" class="' + (state.captionsOn ? "active" : "") + '">CC ' + (state.captionsOn ? "ON" : "OFF") + '</button>' +
              '</div>' +
              '<div class="btn-group">' +
                [1, 1.5, 2].map((rate) => '<button class="' + (state.playbackRate === rate ? "active" : "") + '" data-rate="' + rate + '">' + rate + 'x</button>').join("") +
              '</div>' +
            '</div>' +
            '<div class="chapter-pills">' + chaptersHtml + '</div>' +
            '<div style="margin-top:10px;display:flex;gap:8px;flex-wrap:wrap;align-items:center;font-size:11.5px;color:var(--text-2);font-family:var(--mono)">' +
              '<span class="badge ' + freshClass + '">' + esc(demo.freshness) + '</span>' +
              '<span>' + esc(demo.freshnessReason) + '</span>' +
              (r2Obj ? '<button style="padding:2px 8px;font-size:11px" data-copy="' + esc(r2Obj.publicLatestUrl) + '" data-copy-label="R2 MP4 URL">Copy R2 URL</button>' : '') +
            '</div>' +
          '</div>' +
          '<div style="display:flex;flex-direction:column;gap:14px">' +
            '<div>' +
              '<div class="sidebar-section-title"><span>Synchronized Code Highlights</span><span>' + demo.codeHighlights.length + '</span></div>' +
              '<div class="highlight-list">' + highlightsHtml + '</div>' +
            '</div>' +
            '<div>' +
              '<div class="sidebar-section-title"><span>Narrated Transcript (Click to Seek)</span><span>' + demo.narrationCues.length + ' cues</span></div>' +
              '<div class="transcript-list">' + transcriptHtml + '</div>' +
            '</div>' +
          '</div>' +
        '</div>';
    } else {
      const cmd = "smthrs build //demos:" + (flow.plannedDemoIds[0] || flow.id);
      theaterBody =
        '<div style="background:var(--bg-2);border:1px dashed var(--border-strong);border-radius:var(--radius-md);padding:18px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap">' +
          '<div>' +
            '<div style="font-weight:700;font-size:14px">Narrated Video Planned — Ready for Recording</div>' +
            '<div style="color:var(--text-2);font-size:12.5px;margin-top:4px">Planned demo targets: <code>' + esc(flow.plannedDemoIds.join(", ") || flow.id) + '</code></div>' +
          '</div>' +
          '<button data-copy="' + esc(cmd) + '" data-copy-label="record command">Copy: ' + esc(cmd) + '</button>' +
        '</div>';
    }

    return (
      '<section class="panel">' +
        '<div class="panel-header">' +
          '<div>' +
            '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">' +
              '<h2 class="panel-title">' + esc(flow.name) + '</h2>' +
              '<span class="badge badge-cat">' + esc(flow.category) + '</span>' +
              '<span style="font-family:var(--mono);font-size:11.5px;color:var(--text-2)">' + esc(flow.ownerSurface) + '</span>' +
            '</div>' +
            '<p class="panel-sub">' + esc(flow.description) + '</p>' +
          '</div>' +
          '<div class="btn-group">' +
            '<button data-copy="node --experimental-strip-types demos/harness/lookup.ts ' + esc(flow.id) + ' --json" data-copy-label="CLI lookup command">Copy Agent Lookup</button>' +
            '<button id="btn-mark-reviewed" class="' + (isReviewed ? "reviewed-on" : "primary") + '">' + (isReviewed ? "✅ Reviewed for Release" : "Mark Reviewed for Release (R)") + '</button>' +
          '</div>' +
        '</div>' +
        theaterBody +
      '</section>'
    );
  }

  function renderPillarDrawer(flow) {
    const cards = PILLAR_KEYS.map((key) => {
      const p = flow.pillars[key];
      const badgeClass = p.status === "pass" ? "badge-fresh" : p.status === "partial" ? "badge-stale" : "badge-p0";
      const paths = p.evidencePaths.map((e) => (
        '<div class="evidence-item">' +
          '<span style="color:' + (e.exists ? "var(--pass)" : "var(--gap)") + '">' + (e.exists ? "✓" : "✗") + '</span>' +
          '<span>' + esc(e.path) + (e.fileCount != null ? ' (' + e.fileCount + ' files)' : '') + '</span>' +
        '</div>'
      )).join("");
      return (
        '<div class="pillar-card">' +
          '<div class="pillar-card-head">' +
            '<strong>' + PILLAR_META[key].code + '. ' + esc(PILLAR_META[key].name) + '</strong>' +
            '<span class="badge ' + badgeClass + '">' + esc(p.status) + '</span>' +
          '</div>' +
          '<div style="font-size:12.5px;color:var(--text-1)">' + esc(p.summary) + '</div>' +
          '<div class="evidence-list">' + paths + '</div>' +
        '</div>'
      );
    }).join("");

    const gapsHtml = flow.gaps.length > 0
      ? '<div class="gaps-grid">' +
          flow.gaps.map((g) => {
            const cls = g.severity === "P0" ? "" : g.severity === "P1" ? " p1" : " p2";
            const badgeCls = g.severity === "P0" ? "badge-p0" : g.severity === "P1" ? "badge-p1" : "badge-p2";
            return (
              '<div class="gap-card' + cls + '">' +
                '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:4px">' +
                  '<span class="badge ' + badgeCls + '">' + esc(g.severity) + ' · ' + esc(g.pillar) + '</span>' +
                '</div>' +
                '<div style="font-weight:700;font-size:13px">' + esc(g.title) + '</div>' +
                '<div style="font-size:12px;color:var(--text-2);margin-top:3px">' + esc(g.detail) + '</div>' +
              '</div>'
            );
          }).join("") +
        '</div>'
      : '<div style="color:var(--pass);font-size:12.5px;margin-top:10px">✓ No open P0/P1 verification gaps on this flow.</div>';

    const flowBenchHtml = flow.benchmarks.length > 0
      ? '<div class="bench-highlights" style="margin-top:12px;margin-bottom:0">' +
          flow.benchmarks.map((b) => (
            '<div class="bench-stat-card">' +
              '<div style="font-size:11.5px;color:var(--text-2)">' + esc(b.label) + '</div>' +
              '<div class="bench-metric">' + esc(b.value) + '</div>' +
              (b.baseline ? '<div style="font-size:11px;color:var(--text-3);font-family:var(--mono)">Baseline: ' + esc(b.baseline) + '</div>' : '') +
              '<div style="font-size:12px;color:var(--text-1);margin-top:4px">' + esc(b.note) + '</div>' +
            '</div>'
          )).join("") +
        '</div>'
      : "";

    return (
      '<section class="panel">' +
        '<div class="panel-header">' +
          '<div>' +
            '<h3 class="panel-title">6-Pillar Verification Matrix (A–F) & Evidence</h3>' +
            '<p class="panel-sub">Dynamically scanned against repository source files at build time.</p>' +
          '</div>' +
        '</div>' +
        '<div class="pillars-grid">' + cards + '</div>' +
        flowBenchHtml +
        gapsHtml +
      '</section>'
    );
  }

  function renderBenchmarksPanel(matrix) {
    const b = matrix.benchmarks;
    const highlights = b.highlights.map((h) => (
      '<div class="bench-stat-card">' +
        '<div style="font-size:12px;font-weight:600">' + esc(h.title) + '</div>' +
        '<div class="bench-metric">' + esc(h.metric) + '</div>' +
        '<div style="font-size:12px;color:var(--text-2)">' + esc(h.detail) + '</div>' +
        '<div style="font-size:11px;color:var(--accent);font-family:var(--mono);margin-top:4px">' + esc(h.evidencePath) + '</div>' +
      '</div>'
    )).join("");

    const blockers = b.structuralBlockers.map((bl) => (
      '<div class="gap-card p1">' +
        '<div style="display:flex;justify-content:space-between;align-items:center">' +
          '<strong style="font-size:12.5px">' + esc(bl.title) + '</strong>' +
          '<span class="badge badge-p1">' + bl.impactedRepos + ' repos</span>' +
        '</div>' +
        '<div style="font-size:12px;color:var(--text-2);margin-top:4px">' + esc(bl.detail) + '</div>' +
      '</div>'
    )).join("");

    const rows = b.repos.map((r) => (
      '<tr>' +
        '<td style="font-family:var(--mono);font-weight:600">' + esc(r.repo) + '</td>' +
        '<td style="font-family:var(--mono);color:var(--text-2)">' + esc(r.commit) + '</td>' +
        '<td style="font-family:var(--mono)">' + r.runCount + '</td>' +
        '<td><span class="badge ' + (r.staticallyEligible ? "badge-fresh" : "badge-unrecorded") + '">' + (r.staticallyEligible ? "eligible" : "blocked/native") + '</span></td>' +
        '<td style="color:var(--text-2)">' + esc(r.eligibleJobsNote) + '</td>' +
      '</tr>'
    )).join("");

    return (
      '<section class="panel">' +
        '<div class="panel-header">' +
          '<div>' +
            '<h3 class="panel-title">18-Repo Benchmark Corpus & Real-Caching Audit</h3>' +
            '<p class="panel-sub">Seeded live from <code>' + esc(b.sourceFile) + '</code> (' + b.staticallyEligibleRepos + '/' + b.corpusRepoCount + ' repos statically eligible, ~' + b.eligibleJobSharePct + '% jobs).</p>' +
          '</div>' +
          '<button id="btn-bench-collapse">' + (state.showBenchmarks ? "Collapse 18-Repo Table" : "Expand 18-Repo Table") + '</button>' +
        '</div>' +
        '<div class="bench-highlights">' + highlights + '</div>' +
        (state.showBenchmarks
          ? '<div class="sidebar-section-title" style="margin-top:12px"><span>6 Structural Onboarding & Caching Blockers</span></div>' +
            '<div class="gaps-grid" style="margin-bottom:14px">' + blockers + '</div>' +
            '<div style="overflow-x:auto"><table class="repo-table"><thead><tr><th>Repository</th><th>Pinned Commit</th><th>Recorded Runs</th><th>Status</th><th>Audit Note</th></tr></thead><tbody>' + rows + '</tbody></table></div>'
          : '') +
      '</section>'
    );
  }

  function renderWorkroomPanel(matrix) {
    const chips = matrix.workroomLinks.map((link) => (
      '<div class="workroom-chip">' +
        '<div style="font-weight:600">' + esc(link.title) + '</div>' +
        '<div style="font-family:var(--mono);font-size:11px;color:var(--accent)">' + esc(link.path) + '</div>' +
        '<div style="font-size:11.5px;color:var(--text-2)">' + esc(link.summary) + '</div>' +
      '</div>'
    )).join("");
    return (
      '<section class="panel">' +
        '<div class="panel-header" style="margin-bottom:8px">' +
          '<div><h3 class="panel-title">Company Brain & Workroom Links</h3></div>' +
          '<div style="font-family:var(--mono);font-size:11.5px;color:var(--text-2)">Shortcuts: / search · j/k flow · Space play · r review</div>' +
        '</div>' +
        '<div class="workroom-strip">' + chips + '</div>' +
      '</section>'
    );
  }

  function render() {
    const root = document.getElementById("app");
    if (!root || !state.data) return;
    const matrix = state.data.matrix;
    const filtered = getFilteredFlows();
    const activeFlow = getActiveFlow(filtered);
    const activeDemo = getActiveDemo(activeFlow);

    root.innerHTML =
      '<div class="app-shell">' +
        renderTopbar(matrix) +
        '<div class="workspace">' +
          renderSidebar(matrix, filtered, activeFlow, activeDemo) +
          '<main class="main-pane">' +
            renderTheater(activeFlow, activeDemo) +
            renderPillarDrawer(activeFlow) +
            renderBenchmarksPanel(matrix) +
            renderWorkroomPanel(matrix) +
          '</main>' +
        '</div>' +
      '</div>' +
      '<div id="toast" class="toast"></div>';

    // Bind events
    const searchInput = document.getElementById("search-input");
    if (searchInput) {
      searchInput.addEventListener("input", (e) => {
        state.search = e.target.value;
        const pos = e.target.selectionStart;
        render();
        const nextInput = document.getElementById("search-input");
        if (nextInput) {
          nextInput.focus();
          if (pos != null) nextInput.setSelectionRange(pos, pos);
        }
      });
    }

    document.querySelectorAll("[data-cat]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.category = btn.getAttribute("data-cat");
        render();
      });
    });

    document.querySelectorAll("[data-pillar-filter]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const key = btn.getAttribute("data-pillar-filter");
        state.pillarFilter = state.pillarFilter === key ? null : key;
        render();
      });
    });

    const clearPillar = document.getElementById("btn-clear-pillar");
    if (clearPillar) clearPillar.addEventListener("click", () => { state.pillarFilter = null; render(); });

    document.querySelectorAll("[data-select-flow]").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectFlow(btn.getAttribute("data-select-flow"), btn.getAttribute("data-select-demo"));
      });
    });

    document.querySelectorAll("[data-media-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.mediaMode = btn.getAttribute("data-media-mode");
        render();
      });
    });

    document.querySelectorAll("[data-rate]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.playbackRate = Number(btn.getAttribute("data-rate")) || 1;
        const video = document.getElementById("theater-video");
        if (video) video.playbackRate = state.playbackRate;
        render();
      });
    });

    const ccBtn = document.getElementById("btn-toggle-cc");
    if (ccBtn) {
      ccBtn.addEventListener("click", () => {
        state.captionsOn = !state.captionsOn;
        const video = document.getElementById("theater-video");
        if (video && video.textTracks && video.textTracks.length > 0) {
          video.textTracks[0].mode = state.captionsOn ? "showing" : "hidden";
        }
        render();
      });
    }

    document.querySelectorAll("[data-seek]").forEach((btn) => {
      btn.addEventListener("click", () => seekVideo(btn.getAttribute("data-seek")));
    });

    document.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", () => copyText(btn.getAttribute("data-copy"), btn.getAttribute("data-copy-label") || "text"));
    });

    const markBtn = document.getElementById("btn-mark-reviewed");
    if (markBtn) markBtn.addEventListener("click", () => toggleReviewed(activeFlow.id));

    const exportBtn = document.getElementById("btn-export-signoff");
    if (exportBtn) exportBtn.addEventListener("click", exportSignOff);

    const benchToggle = document.getElementById("btn-bench-toggle");
    if (benchToggle) benchToggle.addEventListener("click", () => { state.showBenchmarks = !state.showBenchmarks; render(); });

    const benchCollapse = document.getElementById("btn-bench-collapse");
    if (benchCollapse) benchCollapse.addEventListener("click", () => { state.showBenchmarks = !state.showBenchmarks; render(); });

    wireVideoSync(activeDemo);
  }

  document.addEventListener("keydown", (e) => {
    const tag = document.activeElement && document.activeElement.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      if (e.key === "Escape") document.activeElement.blur();
      return;
    }
    if (e.key === "/") {
      e.preventDefault();
      const input = document.getElementById("search-input");
      if (input) input.focus();
    } else if (e.key === "j" || e.key === "k") {
      const filtered = getFilteredFlows();
      if (!filtered.length) return;
      const idx = filtered.findIndex((f) => f.id === state.selectedFlowId);
      const next = e.key === "j" ? (idx + 1) % filtered.length : (idx - 1 + filtered.length) % filtered.length;
      selectFlow(filtered[next].id);
    } else if (e.key === "r" && state.selectedFlowId) {
      toggleReviewed(state.selectedFlowId);
    } else if (e.key === " ") {
      const video = document.getElementById("theater-video");
      if (video) {
        e.preventDefault();
        if (video.paused) video.play().catch(() => {});
        else video.pause();
      }
    }
  });

  async function boot() {
    if (window.__SMITHERS_REVIEW_DATA__) {
      state.data = window.__SMITHERS_REVIEW_DATA__;
    } else {
      const [catalogRes, matrixRes] = await Promise.all([
        fetch("./catalog.json"),
        fetch("./verification-matrix.json")
      ]);
      const catalog = await catalogRes.json();
      const matrix = await matrixRes.json();
      let r2Manifest = null;
      try {
        const r2Res = await fetch("./r2-manifest.json");
        if (r2Res.ok) r2Manifest = await r2Res.json();
      } catch (_) {}
      state.data = {
        builtAt: new Date().toISOString(),
        catalog,
        matrix,
        r2Manifest,
        vttByDemoId: {},
        mediaBasePath: "media"
      };
    }

    state.reviewed = loadReviewed(state.data.matrix.gitSha);
    const firstRecorded = state.data.matrix.flows.find((f) => f.linkedDemos.length > 0) || state.data.matrix.flows[0];
    if (firstRecorded) {
      state.selectedFlowId = firstRecorded.id;
      state.selectedDemoId = firstRecorded.linkedDemos[0] ? firstRecorded.linkedDemos[0].id : null;
    }
    render();
  }

  boot().catch((err) => {
    const root = document.getElementById("app");
    if (root) root.innerHTML = '<pre style="padding:24px;color:#f87171">Failed to load Release Review App: ' + esc(err && err.message || err) + '</pre>';
  });
})();
`

/**
 * Renders the complete self-contained HTML for the Smithers Release Review App.
 *
 * @since 1.0.0
 */
export const renderReviewAppHtml = (data: ReviewAppBundleData): string => {
  const title =
    `Smithers Release Review Studio (${data.matrix.summary.overallScorePct}% · ${data.catalog.totalDemos} Demos)`
  return [
    "<!doctype html>",
    "<html lang=\"en\">",
    "<head>",
    "  <meta charset=\"utf-8\" />",
    "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\" />",
    `  <title>${title}</title>`,
    `  <style>${APP_STYLES}</style>`,
    "</head>",
    "<body>",
    "  <div id=\"app\"></div>",
    `  <script>window.__SMITHERS_REVIEW_DATA__ = ${escapeScriptJson(data)};</script>`,
    `  <script>${CLIENT_SCRIPT}</script>`,
    "</body>",
    "</html>",
    ""
  ].join("\n")
}
