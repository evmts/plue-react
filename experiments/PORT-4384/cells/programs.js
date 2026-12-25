// Shapes of agent program, each a code-mode cell body. Written for this experiment, not collected from real runs.
// `one` is whether the whole program is expected to fit in one approval.
const call = `const call = async (name, input) => {
  const reply = await ctx.call("connectors." + name, { input })
  if (reply.ok === false) throw new Error(name + ": " + reply.error.message)
  return reply
}
const issue = (summary, more) => call("jira-software.createIssue", { projectKey: "WEB", issueType: "Task", summary, ...more })
const say = (text, more) => call("telegram.sendMessage", { chatId: -1001234, text, ...more })
const mail = (subject, text) => call("sendgrid.sendEmail", { from: "agent@example.com", to: ["team@example.com"], subject, text })
const text = (body) => call("twilio.sendSms", { accountSid: "AC" + "0".repeat(32), from: "+15550100001", to: "+15550100002", body })
const linear = (title) => call("linear.createIssue", { teamId: "3f0e8a52-6f3b-4c55-9f0a-6a3f0d6c1b11", title })
const row = (fields) => call("airtable.updateRecord", { baseId: "app1", tableId: "tblMeetings", recordId: "rec1", fields })
const move = (listId) => call("trello.moveCard", { cardId: "card-relaunch", listId })
`
export const programs = [
  { name: "ticket, then a message with its link", one: true, body: `const t = await issue("Fix login")
await say("Opened " + t.key + ": " + t.url)` },
  { name: "sub-tasks under a new ticket", one: true, body: `const top = await issue("Launch")
const parts = []
for (const name of ["Copy", "Design", "QA"]) parts.push(await issue(name, { issueType: "Sub-task", parentKey: top.key }))
await say(top.key + " has " + parts.map((p) => p.key).join(", "))` },
  { name: "browse link built from the key", one: true, body: `const t = await issue("Broken footer")
await mail("New ticket", "https://team.example/browse/" + encodeURIComponent(t.key) + "?from=agent")` },
  { name: "branch name from the lower-case key", one: true, body: `const t = await issue("Fix login")
await say("Branch: feature/" + t.key.toLowerCase() + "-fix-login")` },
  { name: "ticket number cut out of the key", one: true, body: `const t = await issue("Fix login")
await text("Ticket #" + t.key.split("-")[1] + " is yours")` },
  { name: "reply to its own message", one: true, body: `const first = await say("Release starts")
await say("Release notes: none", { replyToMessageId: first.messageId })` },
  { name: "Linear issues into a table row", one: true, body: `const made = []
for (const title of ["Rate limits", "Retry copy"]) made.push(await linear(title))
await row({ Tickets: made.map((m) => m.identifier).join(", "), Notes: made.map((m) => m.url).join(" ") })
await move("list-ready")` },
  { name: "same row written twice", one: true, body: `await row({ Status: "Working" })
const t = await issue("Check redirects")
await row({ Status: "Tracked", Tickets: t.key })
await say(t.key + " tracked")` },
  { name: "twenty tickets and a digest", one: true, body: `const keys = []
for (let i = 1; i <= 20; i++) keys.push((await issue("Page " + i)).key)
await mail("20 pages", keys.map((key, i) => (i + 1) + ". " + key).join("\\n"))` },
  { name: "messages only", one: true, body: `await say("Standup in 5")
await text("Standup in 5")` },
  { name: "list sorted by key", one: false, body: `const made = []
for (const name of ["Copy", "Design", "QA", "Legal"]) made.push(await issue(name))
made.sort((a, b) => a.key < b.key ? -1 : 1)
await say(made.map((m) => m.key).join(", "))` },
  { name: "key cut to a fixed width", one: false, body: `const t = await issue("Fix login")
await say("Opened " + t.key.slice(0, 6))` },
  { name: "routing by ticket number", one: false, body: `const t = await issue("Fix login")
if (Number(t.key.split("-")[1]) % 2 === 0) await say(t.key + " goes to team A")
else await text(t.key + " goes to team B")` },
  { name: "padded table of keys", one: false, body: `const t = await issue("Fix login")
await mail("Tickets", t.key.padEnd(12) + "| Fix login")` }
].map(({ name, one, body }) => ({ name, one, program: call + body + "\nctx.done({ ok: true })\n" }))
