/** @jsxImportSource react */
import { cloneElement, isValidElement, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactElement } from "react";
import type { VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";
import { cn } from "@smthrs/ui-css";
import { LoadingBar } from "./loading";
import { useInjectUiCss } from "./styles";

import { buttonVariants } from "./design/variants";
export { buttonVariants };

export type ButtonProps = ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    /** Render the child element instead of a `<button>` (Radix Slot). */
    asChild?: boolean;
    /**
     * Mark the button `aria-busy`, disable interaction while work is in
     * flight, and run a thin `LoadingBar` along its top edge once the work
     * has lasted `LOADING_DELAY_MS`. The label stays, so nothing shifts.
     * Under `asChild`, disabled, busy, and aria-disabled semantics are
     * forwarded, click and Enter/Space activation are blocked, and no bar is
     * injected (the Slot cannot inject one into an arbitrary child element).
     */
    loading?: boolean;
  };

/**
 * Button with shadcn variant anatomy on the Smithers theme tokens.
 *
 * `variant="default"` reproduces the house tinted-brand primary
 * (`.button.primary` in the styleguide) for visual continuity; use
 * `variant="solid"` for shadcn's filled look. Defaults `type="button"` so
 * buttons inside forms never submit accidentally.
 */
export function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  type,
  disabled,
  children,
  ...props
}: ButtonProps) {
  useInjectUiCss();
  const classes = cn(buttonVariants({ variant, size }), className);
  const interactionDisabled = disabled || loading;
  if (asChild) {
    // Slot.Root's public type only declares generic HTML attributes, but it
    // merges arbitrary child props at runtime. Keep `disabled` in a spread so
    // slotted native controls receive the real disabling attribute rather
    // than only advisory aria-disabled state. Spread after the caller's
    // props, and only when active, so a caller can neither un-disable a
    // loading button nor have its own aria state erased when idle.
    const slottedStateProps = {
      ...(type === undefined ? {} : { type }),
      ...(interactionDisabled ? { disabled: true, "aria-disabled": true } : {}),
      ...(loading ? { "aria-busy": true } : {}),
    };
    // Anchors and other non-native children ignore `disabled`, and Slot runs
    // the child's handlers before ours, so guard activation in the capture
    // phase: default navigation never runs and bubble handlers are cut off,
    // while the element stays focusable with aria-disabled. The child's own
    // activation capture handlers would still run first, so they are removed
    // from the child while inactive.
    const { onClickCapture, onKeyDownCapture, ...rest } = props;
    const inertProps = interactionDisabled
      ? {
          onClickCapture: (event: MouseEvent<HTMLButtonElement>) => {
            event.preventDefault();
            event.stopPropagation();
          },
          onKeyDownCapture: (event: KeyboardEvent<HTMLButtonElement>) => {
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              event.stopPropagation();
            } else {
              onKeyDownCapture?.(event);
            }
          },
        }
      : { onClickCapture, onKeyDownCapture };
    const slottedChild =
      interactionDisabled && isValidElement(children)
        ? cloneElement(children as ReactElement<Record<string, unknown>>, {
            onClickCapture: undefined,
            onKeyDownCapture: undefined,
          })
        : children;
    return (
      <Slot.Root data-slot="button" className={classes} {...rest} {...slottedStateProps} {...inertProps}>
        {slottedChild}
      </Slot.Root>
    );
  }
  return (
    <button
      data-slot="button"
      type={type ?? "button"}
      className={classes}
      {...props}
      disabled={interactionDisabled}
      {...(loading ? { "aria-busy": true } : {})}
    >
      {children}
      {loading ? <LoadingBar loading placement="inline" /> : null}
    </button>
  );
}
