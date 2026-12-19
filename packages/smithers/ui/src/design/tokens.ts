// Paper grounds, Patterns controls and CI result roles. No host dependencies.
const light = {
  paper: "#f7f4ee", surface: "#fffefa", wash: "#f0efe7", ink: "#211d18", muted: "#665f54",
  line: "#dedfd8", rule: "#89877d", brand: "#0f766e", onBrand: "#fffefa", focus: "#1565cf",
  success: "#007454", warning: "#9f481c", danger: "#bc3036", run: "#6140cb", ran: "#34597d",
} as const;

export type PaperRole = keyof typeof light;
const dark = {
  paper: "#0d1514", surface: "#15201e", wash: "#1e2b28", ink: "#ece7db", muted: "#b5b2a7",
  line: "#354440", rule: "#82968f", brand: "#45c4b2", onBrand: "#0d1514", focus: "#75baff",
  success: "#4cdeb0", warning: "#ffb185", danger: "#ff8585", run: "#b099ff", ran: "#a3c5e8",
} as const satisfies Record<PaperRole, string>;

export const paperTokens = {
  light, dark,
  common: {
    sans: "Geist, system-ui, sans-serif",
    mono: 'GeistMono, "Geist Mono", ui-monospace, monospace',
    space: "4px", control: "6px", card: "10px", target: "44px", grid: "24px",
  },
} as const;

export type PaperToken = PaperRole | keyof typeof paperTokens.common;
export const paperNames = Object.keys({ ...light, ...paperTokens.common }) as PaperToken[];
export const paperVars = Object.fromEntries(
  paperNames.map(key => [key, `var(--sm-${key})`]),
) as { readonly [K in PaperToken]: `var(--sm-${K})` };
