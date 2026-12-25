/**
 * The keyboard focus indicators every active sheet shares. Each draws a solid
 * `--ring-border` outline: the translucent `--ring` halo alone is too faint to
 * see on a card, and forced-colors mode drops box shadows altogether.
 */
import { tokens as t } from "./tokens.ts";

/** A bordered control with room around it: outline, border and halo. */
export const focusRing =
  `outline:2px solid ${t.ringBorder}; outline-offset:2px; border-color:${t.ringBorder}; box-shadow:0 0 0 3px ${t.ring};`;

/** A link or other unbordered target with room around it. */
export const linkFocus = `outline:2px solid ${t.ringBorder}; outline-offset:2px;`;

/** A row or tab that meets its neighbors, or sits in a box that clips or scrolls. */
export const insetFocus = `outline:2px solid ${t.ringBorder}; outline-offset:-2px;`;
