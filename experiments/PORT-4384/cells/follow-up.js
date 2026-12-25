// What an agent writes in code mode for "turn this meeting into tracked work and tell the team".
const transcript = `
Ana: Thanks all. Where are we on the relaunch?
Ben: I'll finish the pricing page copy by Tuesday.
Chidi: The old redirects still break. I will fix the redirect map by Wednesday.
Ana: Good. I'll book the launch review by Friday.
Dee: I will send the customer list to support by Thursday.
Ben: Nothing else from me.
`
const people = { Ana: "acct-ana", Ben: "acct-ben", Chidi: "acct-chidi", Dee: "acct-dee" }

const must = async (name, input) => {
  const reply = await ctx.call("connectors." + name, { input })
  if (reply.ok === false) throw new Error(name + ": " + reply.error.message)
  return reply
}
const problems = []
const tell = async (name, input) => {
  const reply = await ctx.call("connectors." + name, { input })
  if (reply.ok === false) problems.push(name + ": " + reply.error.message)
}

const meeting = await must("zoom.getMeetingTranscript", { occurrenceUuid: "uuid-42" })
const promises = transcript.split("\n").flatMap((line) => {
  const hit = /^(\w+): .*?I(?:'ll| will) (.+) by (\w+)\.$/.exec(line)
  return hit === null ? [] : [{ who: hit[1], what: hit[2][0].toUpperCase() + hit[2].slice(1), due: hit[3] }]
})

const tickets = []
for (const promise of promises) {
  const issue = await must("jira-software.createIssue", {
    projectKey: "WEB",
    issueType: "Task",
    summary: promise.what,
    description: `${promise.who} promised this in ${meeting.topic}. Due ${promise.due}.`,
    assigneeId: people[promise.who],
    labels: ["meeting"]
  })
  tickets.push({ ...promise, key: issue.key })
}

await must("airtable.updateRecord", {
  baseId: "app1",
  tableId: "tblMeetings",
  recordId: "rec1",
  fields: { Status: "Tracked", Tickets: tickets.map((ticket) => ticket.key).join(", ") }
})
await must("trello.moveCard", { cardId: "card-relaunch", listId: "list-follow-up" })

const lines = tickets.map((ticket) => `${ticket.key}  ${ticket.who}: ${ticket.what}, by ${ticket.due}`)
await tell("telegram.sendMessage", { chatId: -1001234, text: `${meeting.topic}\n${lines.join("\n")}` })
await tell("sendgrid.sendEmail", {
  from: "agent@example.com",
  to: ["team@example.com"],
  subject: `${meeting.topic}: ${tickets.length} follow-ups`,
  text: lines.join("\n")
})
await tell("twilio.sendSms", {
  accountSid: "AC" + "0".repeat(32),
  from: "+15550100001",
  to: "+15550100002",
  body: `Dee, ${tickets[3].key} is yours: ${tickets[3].what}, by ${tickets[3].due}.`
})
ctx.done({ tickets: tickets.map((ticket) => ticket.key), problems })
