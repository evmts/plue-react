export function inquiry(h) {
  const service = (value, title, detail) => h.label.class("service").children(
    h.input.attr("type", "radio").attr("name", "service").attr("value", value).attr("required", ""),
    h.span.children(h.strong.children(title), h.span.children(detail))
  )
  const field = (name, label, type, max) => h.label.children(label,
    h.input.attr("type", type).attr("name", name).attr("autocomplete", name)
      .attr("maxlength", String(max)).attr("required", ""))
  return h.main.class("inquiry").attr("id", "main").attr("aria-labelledby", "contact-heading").children(
    h.h1.attr("id", "contact-heading").children("Work with us"),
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

export function invitation(h) {
  return h.main.class("inquiry invite").attr("id", "main").attr("aria-labelledby", "invite-heading").children(
    h.h1.attr("id", "invite-heading").children("Request a Smithers Cloud invite"),
    h.form.attr("method", "post").attr("action", "/api/invitations").attr("data-kind", "invite").children(
      h.div.class("about").children(
        h.p.children(h.strong.children("Invite-only private alpha. "),
          "We’re testing ways to reduce repeated work across coding agents and GitHub. Savings aren’t guaranteed."),
        h.p.children("We review each request. Access isn’t automatic."),
        h.p.children(h.a.attr("href", "/docs/getting-started/quickstart").children("Try the local benchmark without signup →"),
          " Run the pinned CLI on a trusted TypeScript repo on Linux with working bubblewrap. It measures 10 commits after one warmup commit.")
      ),
      h.div.class("project").children(
        h.label.children("Email", h.input.attr("name", "email").attr("type", "email").attr("autocomplete", "email")
          .attr("maxlength", "254").attr("required", "")),
        h.label.children("Which checks run twice? (optional)",
          h.textarea.attr("name", "message").attr("rows", "3").attr("maxlength", "500")
            .attr("aria-describedby", "privacy").attr("placeholder", "Our agents and GitHub both run the full test suite.")),
        h.small.attr("id", "privacy").children("Requests stay private and expire after 90 days. No repo access needed. Leave out code, links and secrets."),
        h.div.class("send").children(h.button.attr("type", "submit").children("Request an invite →")),
        h.p.attr("role", "alert").children("")
      )
    ),
    h.p.class("confirmation").attr("hidden", "").attr("tabindex", "-1").children(
      "Request received. We’ll email you if we can offer a Smithers Cloud invitation. Access is not automatic. ",
      h.a.attr("href", "/docs/getting-started/quickstart").children("Try the local benchmark →"))
  )
}
