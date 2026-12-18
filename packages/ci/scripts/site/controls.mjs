// One native radio per option. The input covers the full visible label.
export function option(h, name, value, label, checked, accessibleName) {
  let input = h.input.attr("type", "radio").attr("name", name).attr("value", value)
  if (accessibleName) input = input.attr("aria-label", accessibleName)
  return h.label.class("option").children(checked ? input.attr("checked", "") : input, h.span.children(label))
}

export function field(h, name, label, type, max) {
  return h.label.children(label,
    h.input.class("field").attr("type", type).attr("name", name).attr("autocomplete", name)
      .attr("maxlength", String(max)).attr("required", ""))
}

export function submit(h, text) {
  return h.button.class("action primary").attr("type", "submit").children(text)
}
