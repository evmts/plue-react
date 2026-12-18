/**
 * Shared CI tokens for scripts, Cloud and the standalone report. Keep this
 * module free of assets, runtime imports and browser APIs.
 *
 * @since 1.0.0
 */

/**
 * Renders the shared CSS variables under the supplied selector.
 *
 * @since 1.0.0
 * @private
 */
export const theme = (scope: string): string => `
${scope} {
  color-scheme: light dark;
  --sans: Geist, system-ui, sans-serif;
  --mono: GeistMono, ui-monospace, Menlo, monospace;
  --space-1: 4px; --space-2: 8px; --space-3: 12px; --space-4: 16px; --space-5: 20px; --space-6: 24px;
  --r-1: 6px; --r-2: 8px; --r-3: 12px; --r-full: 999px;
  --target: 44px;
  --paper: #fff; --surface: #fff; --wash: #fafafa;
  --ink: #111113; --muted: #626268; --lead: #535359;
  --rule: #c5c7ca; --line: #e7e7ea; --focus: #1570ef;
  --green: #007956; --fill: #059669; --soft: #ecfdf5;
  --bad: #bc3036; --warning: #9f481c; --run: #6140cb; --ran: #34597d;
  --shadow: #16283c14;
}
@media (prefers-color-scheme:dark) {
  ${scope} {
    --paper: #080808; --surface: #101011; --wash: #0c0c0d;
    --ink: #fafafa; --muted: #aaaab1; --lead: #b4b4bb;
    --rule: #47474b; --line: #29292c; --focus: #75baff;
    --green: #4cdeb0; --fill: #11aa7d; --soft: #072f24;
    --bad: #ff8585; --warning: #ffb185; --run: #b099ff; --ran: #a3c5e8;
    --shadow: #0007;
  }
}
${scope} :focus-visible {
  outline: 3px solid var(--focus); outline-offset: var(--space-1)
}
`
