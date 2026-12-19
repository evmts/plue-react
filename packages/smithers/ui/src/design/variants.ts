import { cva } from "class-variance-authority";

export const buttonVariants = cva("sui-button", {
  variants: {
    variant: {
      /** The house primary recipe: tinted brand surface + brand text. */
      default: "sui-button-default",
      /** shadcn's filled look: solid brand background. */
      solid: "sui-button-solid",
      secondary: "sui-button-secondary",
      outline: "sui-button-outline",
      ghost: "sui-button-ghost",
      destructive: "sui-button-destructive",
      link: "sui-button-link",
    },
    size: {
      sm: "sui-button-sm",
      default: "",
      lg: "sui-button-lg",
      icon: "sui-button-icon-size",
    },
  },
  defaultVariants: {
    variant: "default",
    size: "default",
  },
});

export const badgeVariants = cva("sui-badge", {
  variants: {
    variant: {
      /** Brand-tinted pill (the styleguide `.pill` recipe). */
      default: "sui-badge-default",
      /** Quiet chip on a subtle wash. */
      secondary: "sui-badge-secondary",
      outline: "sui-badge-outline",
      /** Status tints shadcn lacks; StatusPill maps onto these. */
      success: "sui-badge-success",
      warning: "sui-badge-warning",
      destructive: "sui-badge-destructive",
      muted: "sui-badge-muted",
    },
  },
  defaultVariants: {
    variant: "default",
  },
});
