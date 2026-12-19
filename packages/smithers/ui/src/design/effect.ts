import type { View } from "@effect/ui";
import type { Html } from "@effect/ui/html";
import type { VariantProps } from "class-variance-authority";
import { badgeVariants, buttonVariants } from "./variants.ts";

export type ButtonOptions<M> = VariantProps<typeof buttonVariants> & {
  type?: "button" | "submit" | "reset";
  disabled?: boolean;
  busy?: boolean;
  onClick?: () => M;
};

export function button<M>(h: Html.H<M>, label: string, options: ButtonOptions<M> = {}) {
  const { type, disabled, busy, onClick, ...variants } = options;
  const element = h.button.class(buttonVariants(variants)).attr("data-slot", "button")
    .attr("type", type ?? "button").attr("disabled", disabled || busy ? "" : undefined)
    .attr("aria-busy", busy ? "true" : undefined);
  return (onClick && !disabled && !busy ? element.on("click", onClick) : element).children(label);
}

export type BadgeVariant = VariantProps<typeof badgeVariants>["variant"];
export function badge<M>(h: Html.H<M>, label: string, variant?: BadgeVariant) {
  return h.span.class(badgeVariants({ variant })).attr("data-slot", "badge").children(label);
}

export interface FieldOptions<M> {
  name: string;
  label: string;
  id?: string;
  type?: "text" | "email" | "search" | "url" | "password";
  placeholder?: string;
  required?: boolean;
  disabled?: boolean;
  error?: string;
  value?: string;
  onInput?: (value: string) => M;
}

export function field<M>(h: Html.H<M>, options: FieldOptions<M>) {
  const { name, label, id = name, error, value, onInput } = options;
  let input = h.input.class("sui-input").attr("data-slot", "input").attr("name", name)
    .attr("id", id).attr("type", options.type ?? "text").attr("placeholder", options.placeholder)
    .attr("required", options.required ? "" : undefined).attr("disabled", options.disabled ? "" : undefined)
    .attr("aria-invalid", error ? "true" : undefined).attr("aria-describedby", error ? id + "-error" : undefined);
  if (value !== undefined) input = input.value(value);
  if (onInput) input = input.on("input", event => onInput(event.value));
  return h.div.class("sm-field").children(
    h.label.attr("for", id).children(label), input,
    error && h.span.class("sm-error").attr("id", id + "-error").children(error),
  );
}

export interface SegmentOptions<M> {
  name: string;
  label: string;
  options: ReadonlyArray<{ value: string; label: string }>;
  value: string;
  onChange?: (value: string) => M;
}

export function segment<M>(h: Html.H<M>, { name, label, options, value, onChange }: SegmentOptions<M>) {
  return h.fieldset.class("sm-segment").children(h.legend.children(label),
    ...options.map(option => {
      const radio = h.input.attr("type", "radio").attr("name", name).attr("value", option.value);
      const selected = value === option.value;
      const input = onChange
        ? radio.checked(selected).on("change", () => onChange(option.value))
        : radio.attr("checked", selected ? "" : undefined);
      return h.label.children(input, h.span.children(option.label));
    }),
  );
}

type Child<M> = View.Content<M> | string;
export interface CardOptions<M> {
  title: string;
  description?: string;
  action?: Child<M>;
  content: Child<M>;
  footer?: Child<M>;
}

export function card<M>(h: Html.H<M>, { title, description, action, content, footer }: CardOptions<M>) {
  const part = (slot: string) => h.div.class("sui-card-" + slot).attr("data-slot", "card-" + slot);
  return h.section.class("sui-card").attr("data-slot", "card").children(
    part("header").children(
      h.h2.class("sui-card-title").attr("data-slot", "card-title").children(title),
      action && part("action").children(action),
      description && h.p.class("sui-card-description").attr("data-slot", "card-description").children(description),
    ),
    part("content").children(content),
    footer && part("footer").children(footer),
  );
}
