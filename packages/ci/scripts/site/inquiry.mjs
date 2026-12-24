import { field, submit } from "./controls.mjs"

// HTML patterns and the Worker use the same repository-root URL contract.
export const repositoryUrl = /^https:\/\/github\.com\/[A-Za-z0-9](?:[A-Za-z0-9\-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}\/?$)[A-Za-z0-9_.\-]{1,100}\/?$/

function privacy(h, purpose) {
  return h.small.class("privacy").children(
    purpose, " Requests stay private and expire after 90 days. ",
    h.a.attr("href", "https://smithers.sh/privacy/").children("Privacy policy"), " · ",
    h.a.attr("href", "mailto:support@smithers.sh").children("Request deletion or help")
  )
}

export function inquiry(h) {
  const service = (value, title, detail) => h.label.class("service").children(
    h.input.attr("type", "radio").attr("name", "service").attr("value", value).attr("required", ""),
    h.span.children(h.strong.children(title), h.span.children(detail))
  )
  return h.main.class("inquiry").attr("id", "main").attr("aria-labelledby", "contact-heading").children(
    h.h1.attr("id", "contact-heading").children("Work with us"),
    h.form.attr("method", "post").attr("action", "/api/inquiries").children(
      h.fieldset.children(
        h.legend.children("What kind of help do you need?"),
        service("consulting", "Consulting", "We’ll review your CI pipeline and give you a plan to speed it up."),
        service("embedded", "Forward-deployed engineering", "A Smithers engineer works alongside your team to build and ship the changes.")
      ),
      h.div.class("project").children(
        field(h, "name", "Name", "text", 100),
        field(h, "email", "Work email", "email", 254),
        h.label.children("What would you like to improve?",
          h.textarea.class("field").attr("name", "message").attr("required", "").attr("rows", "4").attr("maxlength", "2000")
            .attr("placeholder", "Tell us about your current setup and what’s slowing you down.")),
        privacy(h, "We use your name, email and message to respond to your inquiry."),
        h.div.class("send").children(
          submit(h, "Send inquiry →"),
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
        h.p.children("Join the private waitlist. We review each request. Access isn’t automatic."),
        h.p.children(h.a.attr("href", "/docs/getting-started/quickstart").children("Try the local benchmark without signup →"),
          " Run the pinned CLI on a trusted TypeScript repo on Linux with working bubblewrap. Inspect the build graph first. Verify a warmup and one change before replaying more history.")
      ),
      h.div.class("project").children(
        field(h, "email", "Email", "email", 254),
        h.label.children("Public GitHub repository URL",
          h.input.class("field").attr("name", "repository").attr("type", "url").attr("required", "")
            .attr("pattern", repositoryUrl.source).attr("placeholder", "https://github.com/org/repo")
            .attr("title", "Use https://github.com/owner/repo").attr("aria-describedby", "repository-help")),
        h.small.attr("id", "repository-help").children("Private repository? ",
          h.a.attr("href", "/contact").children("Contact us for consulting or forward-deployed engineering"), "."),
        privacy(h, "We use your email and repository URL to review your request and follow up."),
        h.div.class("send").children(submit(h, "Request an invite →")),
        h.p.attr("role", "alert").children("")
      )
    ),
    h.p.class("confirmation").attr("hidden", "").attr("tabindex", "-1").children(
      "Request received. We’ll email you if we can offer a Smithers Cloud invitation. Access is not automatic. ",
      h.a.attr("href", "/docs/getting-started/quickstart").children("Try the local benchmark →"))
  )
}
