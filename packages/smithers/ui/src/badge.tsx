/** @jsxImportSource react */
import type { ComponentProps } from "react";
import type { VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "@smthrs/ui-css";
import { useInjectUiCss } from "./styles";

import { badgeVariants } from "./design/variants";
export { badgeVariants };

export type BadgeProps = ComponentProps<"span"> &
  VariantProps<typeof badgeVariants> & {
    /** Render the child element instead of a `<span>` (Radix Slot). */
    asChild?: boolean;
  };

/**
 * Small sentence-case pill, pixel-compatible with the styleguide
 * `.badge` (22px, 12px at weight 650, rounded-full).
 */
export function Badge({ className, variant, asChild = false, ...props }: BadgeProps) {
  useInjectUiCss();
  const Comp = asChild ? Slot.Root : "span";
  return <Comp data-slot="badge" className={cn(badgeVariants({ variant }), className)} {...props} />;
}
