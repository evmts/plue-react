export function inquiry(h) {
  const service = (value, title, detail) => h.label.class("service").children(
    h.input.attr("type", "radio").attr("name", "service").attr("value", value).attr("required", ""),
    h.span.children(h.strong.children(title), h.span.children(detail))
  )
  const field = (name, label, type, max) => h.label.children(label,
    h.input.attr("type", type).attr("name", name).attr("autocomplete", name)
      .attr("maxlength", String(max)).attr("required", ""))
  return h.section.class("inquiry").attr("id", "contact").attr("aria-labelledby", "contact-heading").children(
    h.h2.attr("id", "contact-heading").children("Work with us"),
    h.form.attr("method", "post").attr("action", "/api/inquiries").children(
      h.fieldset.children(
        h.legend.children("What kind of help do you need?"),
        service("consulting", "Consulting", "We’ll review your CI pipeline and give you a plan to speed it up."),
        service("embedded", "Forward-deployed engineering", "A Smithers engineer works alongside your team to build and ship the changes.")
      ),
      h.div.class("project").children(
        field("name", "Name", "text", 100),
        field("email", "Work email", "email", 254),
        h.label.children("What would you like to improve?",
          h.textarea.attr("name", "message").attr("required", "").attr("rows", "4").attr("maxlength", "2000")
            .attr("placeholder", "Tell us about your current setup and what’s slowing you down.")),
        h.div.class("send").children(
          h.button.attr("type", "submit").children("Send inquiry →"),
          h.small.children("We’ll reply by email.")
        ),
        h.p.attr("role", "alert").children("")
      )
    ),
    h.p.class("confirmation").attr("hidden", "").attr("tabindex", "-1").children("Thanks for reaching out. We’ll follow up by email.")
  )
}
