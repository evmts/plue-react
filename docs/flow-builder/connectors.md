# Connector specifications for Smithers Flows

Each numbered entry describes a job and the boundary of a provider action. The larger job can require several actions, a decision by a person or steps handled by the connected agent. The numbers identify the original fifty choices. Research priority can change independently.

## Common behavior

- An action takes a named connection and structured input. Expose that same action through a workflow to code mode, MCP and skills. The connection sets the authorized account, workspace and permissions. Keep credentials out of arguments, results and diagnostics.
- Before a write, show the account, target, content and consequence. Require approval for that exact action. Changing any of those invalidates approval. Record the provider receipt. A lost reply can leave a write uncertain. Reconcile before another attempt.
- Label simulated runs and make them usable offline. A missing live connection should offer setup or simulation. Never silently substitute a sample for a real result. Preserve empty, denied, pending and unknown outcomes separately.
- Use the same interface for sample and real services. Repeat a fixture with changed identifiers, Unicode, zero, empty collections, absent fields and malformed responses. Check both the result and the exact number of calls. Exercise permission denial, rate limits and a lost reply after submission.
- For inbound events, verify bounded original bytes before accepting them. Replaying one authenticated delivery must have one effect. For reports, bind filters to authorized read-only queries. For lists, preserve cursors and flag incomplete results.
- For an end-to-end check, start the workflow with a test connection, examine the provider request and journal, then resume that same run and check for duplicate actions. Use an isolated account for provider checks. External messaging and publishing require approved test destinations.

## How to read the evidence

Descriptions of n8n and its public checks are independent summaries. Reference links identify the observed materials. The proposed interface and acceptance cases describe Smithers behavior. A linked test may cover only a neighboring operation. The checks were inspected, without running n8n. No upstream implementation, fixtures or test bodies are included. This document describes the target experience, including follow-on steps beyond the first connector action.

- [1. Google Sheets](#connector-1)
- [2. Gmail](#connector-2)
- [3. Slack](#connector-3)
- [4. Google Drive](#connector-4)
- [5. GitHub](#connector-5)
- [6. Notion](#connector-6)
- [7. Google Calendar](#connector-7)
- [8. Telegram](#connector-8)
- [9. Outlook](#connector-9)
- [10. Jira](#connector-10)
- [11. Google Docs](#connector-11)
- [12. HubSpot](#connector-12)
- [13. Airtable](#connector-13)
- [14. Microsoft Teams](#connector-14)
- [15. Excel](#connector-15)
- [16. OneDrive](#connector-16)
- [17. Zoom](#connector-17)
- [18. Salesforce](#connector-18)
- [19. Linear](#connector-19)
- [20. WhatsApp Business](#connector-20)
- [21. PostgreSQL](#connector-21)
- [22. Supabase](#connector-22)
- [23. Discord](#connector-23)
- [24. SharePoint](#connector-24)
- [25. Zendesk](#connector-25)
- [26. Stripe](#connector-26)
- [27. Shopify](#connector-27)
- [28. Figma](#connector-28)
- [29. Google Slides](#connector-29)
- [30. Dropbox](#connector-30)
- [31. Asana](#connector-31)
- [32. ClickUp](#connector-32)
- [33. Trello](#connector-33)
- [34. Confluence](#connector-34)
- [35. GitLab](#connector-35)
- [36. Amazon S3](#connector-36)
- [37. BigQuery](#connector-37)
- [38. MySQL](#connector-38)
- [39. Sentry](#connector-39)
- [40. Datadog](#connector-40)
- [41. Intercom](#connector-41)
- [42. QuickBooks Online](#connector-42)
- [43. Typeform](#connector-43)
- [44. Calendly](#connector-44)
- [45. Twilio](#connector-45)
- [46. SendGrid](#connector-46)
- [47. WordPress](#connector-47)
- [48. LinkedIn](#connector-48)
- [49. YouTube](#connector-49)
- [50. Google Analytics](#connector-50)

<a id="connector-1"></a>

## 1. Google Sheets

**Job** — n8n reads rows and supports append or update. Flows previews a keyed change and waits for confirmation before modifying any row.

**Start** — A row is added or edited in the selected sheet. Ignore unrelated tabs.

**Input** — Require a spreadsheet ID and tab name as text. Choose a key column for matching, such as Lead ID. Optionally limit the range to Leads!A2:D50 and filter on a value such as L17.

**Result** — Return matching rows as a list of named cell values and their row numbers. Preview one proposed action, such as changing row 8 from New to Qualified.

**Watch for** — A filtered lookup can return only the first match by default. Check all matches before treating a key as unique. Row positions can change after sorting.

**Acceptance case** — Place L17 on rows 8 and 12. Request an update for L17. Show both matches, require disambiguation and leave both rows unchanged.

**Evidence** — Public tests include an empty sheet, missing column names and a header below the first row.

[n8n · Google Sheets actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlesheets/) · [n8n · Google Sheets trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.googlesheetstrigger/) · [Google Sheets · Read spreadsheet values](https://developers.google.com/workspace/sheets/api/reference/rest/v4/spreadsheets.values/get) · [n8n · Row matching and updates](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlesheets/sheet-operations/) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Sheet/test/v2/node/appendOrUpdate.test.ts)

<a id="connector-2"></a>

## 2. Gmail

**Job** — n8n retrieves a conversation and creates a draft. Flows groups messages by thread and previews the reply. Saving a draft and sending it are separate decisions.

**Start** — Poll for newly received messages. Optionally restrict by sender, search query or label.

**Input** — Require a mailbox and thread ID as text, such as me and t42. A draft needs a subject, body and content type. Optionally supply recipient addresses and the original thread ID.

**Result** — Show the ordered messages with message IDs, sender and subject. For a saved reply return a draft ID, such as d23, and its associated thread ID. No delivery is implied.

**Watch for** — A matching subject alone cannot establish a reply. Preserve the thread ID, the subject and the original message references.

**Acceptance case** — Create two unrelated conversations titled Renewal. Select t42 and save one reply draft. Verify that only t42 contains the draft and that Sent remains unchanged.

**Evidence** — A public draft test covers the absence of reply references for an empty thread.

[n8n · Gmail actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.gmail/) · [n8n · Gmail trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.gmailtrigger/) · [Gmail · Thread and reply requirements](https://developers.google.com/workspace/gmail/api/guides/threads) · [Gmail · Retrieve a thread](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get) · [Gmail · Save an unsent draft](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/create) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Gmail/test/v2/draft.encode.test.ts)

<a id="connector-3"></a>

## 3. Slack

**Job** — n8n retrieves replies to a channel message. Flows summarizes the conversation and proposes a handoff without posting it.

**Start** — A mention or new message arrives in a permitted channel. A reply should lead back to its original thread.

**Input** — Require a channel ID and a message timestamp as text, such as C81 and 1720000000.001200. Accept an optional page cursor and integer result limit.

**Result** — Return a list with the parent and available replies, each with timestamp, author when available and text. A two-reply thread returns three messages. Include a cursor if more remain.

**Watch for** — A message with no replies still returns its parent. Preserve the timestamp exactly, including trailing zeroes.

**Acceptance case** — Read a thread containing only the parent. Show its text, zero replies and one draft handoff. Confirm that the channel received no message.

**Evidence** — Trigger tests cover alternative channel identifiers and ignoring events from excluded users. They do not establish reply pagination.

[n8n · Slack actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.slack/) · [n8n · Slack trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.slacktrigger/) · [Slack · Retrieve a conversation](https://docs.slack.dev/reference/methods/conversations.replies/) · [n8n · Create draft messages](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.gmail/draft-operations/) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Slack/test/SlackTrigger.test.ts)

<a id="connector-4"></a>

## 4. Google Drive

**Job** — n8n searches files and folders and downloads files. Flows identifies the intended document before attempting a text preview. Exporting a native document is distinct from downloading an uploaded file.

**Start** — Watch the selected file or folder for changes. A manual test can surface the latest matching change rather than a complete history.

**Input** — Require a search scope and text query, such as Release notes in folder F12. Optionally give a shared drive ID and continuation token. Require a file ID for retrieval.

**Result** — List file IDs, names and content types, plus any next-page token or incomplete-search flag. For a selected text document show its source ID and extracted text.

**Watch for** — Drive search can include deleted items. Exclude trashed files and qualify duplicate names by folder. A native document needs a supported export format.

**Acceptance case** — In F12 put one active and one trashed document named Release notes. Search and preview the active item only. Verify that no contents from the deleted file appear.

**Evidence** — Public search tests cover limited and complete results and queries containing several apostrophes.

[n8n · Google Drive actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googledrive/) · [n8n · Google Drive trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.googledrivetrigger/) · [Google Drive · Search Drive files](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/list) · [Google Drive · Download or export Drive files](https://developers.google.com/workspace/drive/api/guides/manage-downloads) · [Google Drive · Export native documents](https://developers.google.com/workspace/drive/api/reference/rest/v3/files/export) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Drive/test/v2/node/fileFolder/search.test.ts)

<a id="connector-5"></a>

## 5. GitHub

**Job** — n8n can retrieve a pull request and its diff and create comments. Flows adds a separate check lookup for the current revision and prepares an unpublished review. It does not merge.

**Start** — A pull request opens or its head revision changes. Recheck the revision before presenting results.

**Input** — Require owner and repository as text plus an integer pull request number, for example acme, cart and 42. Use its head commit identifier for checks. Optionally filter by check name.

**Result** — Show the request number, title, head revision, and a list of check names, statuses and conclusions. A running check can have a null conclusion. Keep the proposed comment as text.

**Watch for** — Checks on the old head do not prove the new one passed. Commit statuses can also exist independently of check runs.

**Acceptance case** — Give revision A a passing build. Push B with one pending build. Show B as pending, flag A as superseded and post no comment.

**Evidence** — Public tests cover creating draft and cross-fork pull requests and reporting validation failures. They do not verify this check summary.

[n8n · GitHub actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.github/) · [n8n · GitHub trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.githubtrigger/) · [GitHub · Retrieve a pull request](https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request) · [GitHub · List checks on a revision](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference) · [GitHub · Read commit statuses](https://docs.github.com/en/rest/commits/statuses#get-the-combined-status-for-a-specific-reference) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Github/__tests__/Github.pullRequest.test.ts)

<a id="connector-6"></a>

## 6. Notion

**Job** — n8n searches pages and can update database pages. Flows locates a candidate and proposes a property change. Selecting a page does not authorize a write.

**Start** — A page is added to or updated in a chosen database, or the user requests a title search.

**Input** — Use a title query such as Launch plan and restrict results to pages. A search cursor is optional. Require the selected page ID and a typed property change before any update.

**Result** — Return pages with IDs, titles when available, links and continuation status. Show a proposed change such as Status moving from Draft to Review beside the selected page.

**Watch for** — Search is title-based and newly shared pages may take time to appear. A zero-result search does not establish that no such page exists.

**Acceptance case** — Return two accessible pages called Launch plan. Choose the second by link and show only its proposed change, for example Status from Draft to Review. Leave both pages untouched.

**Evidence** — A public page-search test is present. No separate evidence of delayed indexing coverage was verified.

[n8n · Notion actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.notion/) · [n8n · Notion trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.notiontrigger/) · [Notion · Search page titles](https://developers.notion.com/reference/post-search) · [Notion · Search visibility and limitations](https://developers.notion.com/reference/search-optimizations-and-limitations) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Notion/test/node/v2/page/search.test.ts)

<a id="connector-7"></a>

## 7. Google Calendar

**Job** — n8n lists calendar events and can act on event changes. Flows identifies specific meetings needing follow-up and drafts next steps without inviting attendees.

**Start** — An event ends, changes or is cancelled. A scheduled review can also read a bounded period.

**Input** — Require a calendar identifier such as primary and a review window. Use date-times with offsets, for example 2026-12-18T09:00:00-08:00. Optionally expand recurring meetings or request the next page.

**Result** — Return matching events with ID, status, title, start and end. Timed events carry date-times, while all-day events use dates. Show the occurrence tied to each draft follow-up.

**Watch for** — The time window tests for overlap. An event finishing exactly at the lower bound is excluded. Recurring instances can be moved or cancelled independently.

**Acceptance case** — For a 09:00–10:00 review, include a meeting from 08:50–09:15 and exclude one ending at 09:00. Do not create invitations.

**Evidence** — Public tests cover alternative ways of selecting the next or first occurrence of recurring events.

[n8n · Google Calendar actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlecalendar/) · [n8n · Google Calendar trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.googlecalendartrigger/) · [Google Calendar · List calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events/list) · [Google Calendar · Event fields](https://developers.google.com/workspace/calendar/api/v3/reference/events) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Calendar/test/node/event.getAll.test.ts)

<a id="connector-8"></a>

## 8. Telegram

**Job** — n8n accepts incoming bot messages and sends text replies. Flows prepares a response for the original chat and waits for review before sending.

**Start** — A new bot message arrives. Restrict to approved chats or users when appropriate. Treat edited messages and button interactions as separate events.

**Input** — Require a chat ID, either a number or a channel handle, and reply text such as Your order is ready. Optionally include the original numeric message ID and a forum topic ID.

**Result** — Return a preview with the target chat, text and reply target. Only after sending, return the Telegram message with its numeric ID, such as 18, chat and timestamp. This is not a read receipt.

**Watch for** — A topic ID and a message ID serve different purposes. Text is limited to 4,096 characters after formatting is interpreted.

**Acceptance case** — Place a message numbered 17 in each of two chats. Approve a response to chat A, topic 8. Expect one reply there, linked to 17, and no message in chat B.

**Evidence** — Public trigger tests exercise chat and user restrictions for button interactions and receipt of updates without attachment downloads.

[n8n · Telegram actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.telegram/) · [n8n · Telegram trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.telegramtrigger/) · [Telegram · Send a bot message](https://core.telegram.org/bots/api#sendmessage) · [n8n · Message options](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.telegram/message-operations/) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Telegram/tests/TelegramTrigger.node.test.ts)

<a id="connector-9"></a>

## 9. Outlook

**Job** — n8n lists messages and events and creates drafts. Flows groups messages by conversation, suggests related calendar items and prepares a follow-up. Sending remains separate.

**Start** — A message arrives in the connected mailbox. Query the relevant calendar separately for meeting context.

**Input** — Identify the mailbox and optionally a folder, such as Inbox. Accept an optional integer page size and chosen fields. Use a conversation ID such as c17 to group related messages.

**Result** — Return a list of messages with text IDs, conversation IDs, subjects and received times, such as Renewal in c17. Keep event IDs separate. Include a next-page link when the result is incomplete.

**Watch for** — Message IDs can change when mail moves between folders. Do not equate identical subject lines with a single conversation.

**Acceptance case** — Supply three messages titled Renewal, two in c17 and one in c42. Select c17 and expect only its two messages in the follow-up preview. Send nothing.

**Evidence** — The public suite contains a message-listing test. Cross-folder identity behavior was not verified there.

[n8n · Outlook actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.microsoftoutlook/) · [n8n · Outlook trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.microsoftoutlooktrigger/) · [Outlook · List messages](https://learn.microsoft.com/en-us/graph/api/user-list-messages?view=graph-rest-1.0) · [Outlook · Message identity](https://learn.microsoft.com/en-us/graph/api/resources/message?view=graph-rest-1.0) · [Outlook · List calendar events](https://learn.microsoft.com/en-us/graph/api/calendar-list-events?view=graph-rest-1.0) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Microsoft/Outlook/test/v2/node/message/getAll.test.ts)

<a id="connector-10"></a>

## 10. Jira

**Job** — n8n creates issues and retrieves details. Flows turns a reviewed decision into a proposed issue. The issue exists only after a person confirms creation.

**Start** — An accepted meeting action starts the draft. A separate Jira event, such as Issue Created, can confirm the resulting ticket.

**Input** — Require a project key, an issue type and a summary, for example WEB, Task and Add checkout labels. Accept optional description, labels as a list and assignee ID, subject to project rules.

**Result** — Preview the fields and any missing requirements. After creation return the issue identifier, key such as WEB-73 and resource link. A draft has no issued key.

**Watch for** — Projects and issue types can require different fields. Subtasks need a valid parent. A missing required field should keep the draft available for correction.

**Acceptance case** — Select a subtask without a parent. Show the missing parent and create nothing. Add WEB-72, confirm once and expect one child issue under WEB-72.

**Evidence** — Public tests cover listing issues with custom filters and selected fields. They do not establish the proposed draft behavior.

[n8n · Jira actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.jira/) · [n8n · Jira trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.jiratrigger/) · [Atlassian · Issue events](https://developer.atlassian.com/cloud/jira/platform/webhooks/) · [Jira · Create an issue](https://developer.atlassian.com/cloud/jira/platform/rest/v3/api-group-issues/#api-rest-api-3-issue-post) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Jira/__test__/Jira.node.test.ts)

<a id="connector-11"></a>

## 11. Google Docs

**Job** — n8n retrieves and updates documents. Flows reads a selected document and proposes revisions with locations. A preview leaves the source unchanged.

**Start** — Start on demand or use a separate Drive change watcher. Reading a document does not subscribe to edits.

**Input** — Require a document ID as text or a supported Drive link. Optionally request all tabs with a true or false choice and identify a target tab, such as Notes.

**Result** — Show the document ID, title and a list of passages grouped by tab and section. Attach each proposed change to its source, such as replacing Friday with Monday in the Notes tab.

**Watch for** — Without the all-tabs option, a document read can expose only its first tab. A missing passage on that tab is not proof the document lacks it.

**Acceptance case** — Place a due date only in the second tab. Request a full review and expect one suggested date correction tied to that tab, leaving the original intact.

**Evidence** — Public tests cover deriving the document identifier from a Drive link.

[n8n · Google Docs actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googledocs/) · [n8n · Drive change trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.googledrivetrigger/) · [Google Docs · Retrieve a document](https://developers.google.com/workspace/docs/api/reference/rest/v1/documents/get) · [Google Docs · Document tabs](https://developers.google.com/workspace/docs/api/how-tos/tabs) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Docs/test/GoogleDocs.document.test.ts)

<a id="connector-12"></a>

## 12. HubSpot

**Job** — n8n searches contacts and retrieves deals. Flows follows the selected contact’s deal associations and proposes the next action without changing stages or creating records.

**Start** — A contact is created or a relevant contact or deal property changes. Alternatively, request a review for one contact.

**Input** — Require a contact ID or a unique email such as lee@example.org. Request associated deal IDs, then optionally restrict by pipeline or stage.

**Result** — Return the contact ID, a list of associated deal IDs, names and stages, and a proposed next step for one deal, such as a reminder for Renewal 42. Preserve an empty list if no deals are found.

**Watch for** — A contact can be associated with multiple deals. Associations can be paginated. Do not infer a unique deal from the first result or from a shared email domain.

**Acceptance case** — Associate Lee with two open deals in different pipelines. With no filter, show both and ask which to follow. With the renewal pipeline selected, draft one follow-up and make no CRM change.

**Evidence** — The public suite has separate coverage for contacts and deals. It does not establish the proposed choice between multiple associated deals.

[n8n · HubSpot actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.hubspot/) · [n8n · HubSpot trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.hubspottrigger/) · [HubSpot · Retrieve contacts](https://developers.hubspot.com/docs/api-reference/crm-contacts-v3/basic/get-crm-v3-objects-contacts-contactId) · [HubSpot · CRM associations](https://developers.hubspot.com/docs/api-reference/crm-associations-v4/basic/get-crm-v4-objects-objectType-objectId-associations-toObjectType) · [HubSpot · Read deals](https://developers.hubspot.com/docs/api-reference/crm-deals-v3/basic/get-crm-v3-objects-deals-dealId) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Hubspot/__test__/Hubspot.node.test.ts)

<a id="connector-13"></a>

## 13. Airtable

**Job** — n8n lists records and updates matching records. Flows previews reviewed fields on a single selected record and applies only confirmed changes.

**Start** — Poll a table using a creation or last-modified field. A manual review can instead start from a known record ID.

**Input** — Require a base ID, a table ID and a record ID as text, such as app12, tbl45 and rec78. Accept typed changes, such as setting Seats to the number 12. Automatic conversion is optional.

**Result** — Show the selected record ID and changed values before and after. After confirmation, return the updated record ID and available fields, such as Seats 12 and Owner Lee.

**Watch for** — A partial update preserves omitted fields. A full replacement can erase them. Lookup values may identify more than one record, so require a unique target.

**Acceptance case** — Give two records the same account name. Select the second by its ID and change Seats from 8 to 12. Verify its owner remains Lee and the first record stays unchanged.

**Evidence** — Public tests cover updates by ID, multiple matching lookup values and optional conversion of supplied values.

[n8n · Airtable actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.airtable/) · [n8n · Airtable trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.airtabletrigger/) · [Airtable · Update one record](https://airtable.com/developers/web/api/update-record) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Airtable/test/v2/node/record/update.test.ts)

<a id="connector-14"></a>

## 14. Microsoft Teams

**Job** — n8n reads channel messages and their replies. A proposed task should preserve the source thread. Creating the task is a separate action.

**Start** — New Channel Message starts a review in the selected team and channel. Fetch the conversation again before assigning work.

**Input** — Require team ID, channel ID and parent message ID as strings. Example parent “1760000000000”. Optionally limit replies to 20 items.

**Result** — Return a list of replies with string id, replyToId, body content and content type. Example reply “1760000000123” points to parent “1760000000000”.

**Watch for** — The ordinary channel list omits replies. Message content may contain formatting and mentions. Reading the parent alone can miss a change of owner.

**Acceptance case** — A parent asks Kai to prepare notes. A reply assigns Jo instead. Read the thread and show Jo as the proposed owner, retain both message IDs and create no task.

**Evidence** — The public check exercises reply retrieval for a selected channel message and includes each reply’s parent ID.

[n8n · Microsoft Teams actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.microsoftteams/) · [n8n · Microsoft Teams trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.microsoftteamstrigger/) · [Microsoft Graph · Thread replies](https://learn.microsoft.com/en-us/graph/api/chatmessage-list-replies?view=graph-rest-1.0) · [Microsoft Graph · Channel messages](https://learn.microsoft.com/en-us/graph/api/channel-list-messages?view=graph-rest-1.0) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Microsoft/Teams/test/v2/node/channelMessage/getAllReplies.test.ts)

<a id="connector-15"></a>

## 15. Excel

**Job** — n8n lists rows from an Excel table in OneDrive. Comparing those rows with another source is a review step. Appending or overwriting cells requires a separate action.

**Start** — Run on demand or on a schedule. A OneDrive file-change event can prompt a fresh read, but does not identify the changed table row.

**Input** — Require workbook, worksheet and table identifiers as strings, for example “Book7”, “Sales” and “Orders”. Optional row limit is a positive integer, such as 50. Select a business key such as “Order”.

**Result** — A table row has a zero-based integer index and a grid of values. Example row 0 contains order “A7”, quantity 3 and paid false. Keep numbers and booleans distinct from text.

**Watch for** — Sorting changes the row index. Treat duplicate business keys as ambiguous, and keep cell errors distinct from blank values.

**Acceptance case** — Read two rows for A7 and A8. Swap their positions and change A7 quantity from 3 to 4. Compare by order key and report exactly one changed value without writing.

**Evidence** — The public table-read check covers indexed rows and their cell values. It does not establish business-key matching.

[n8n · Excel actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.microsoftexcel/) · [Microsoft Graph · Read table rows](https://learn.microsoft.com/en-us/graph/api/table-list-rows?view=graph-rest-1.0) · [Microsoft Graph · Row values](https://learn.microsoft.com/en-us/graph/api/resources/workbooktablerow?view=graph-rest-1.0) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Microsoft/Excel/test/v2/node/table/getRows.test.ts)

<a id="connector-16"></a>

## 16. OneDrive

**Job** — n8n watches for file changes and retrieves a file by ID. Start with a list of changed items. Downloading content or sharing a file is a different action.

**Start** — Poll the selected drive for file creation or update. Use the corresponding folder events only when folder changes matter.

**Input** — Require a drive scope and event choice. Optionally narrow to folder ID “F12”. A file read needs the item ID as text, for example “I47”.

**Result** — Return item ID and name as text, lastModifiedDateTime as a timestamp and eTag as a version string when available. Example “I47”, “Budget”, version “v3”.

**Watch for** — Switching the target invalidates the previous change position. Tracking by name can duplicate a renamed item.

**Acceptance case** — Watch drive A, then switch to drive B. Change one file in each. Expect only B’s matching item, and no result when a later poll finds no changes.

**Evidence** — Public checks cover empty results, retaining a valid position and resetting it when the watched target changes.

[n8n · OneDrive actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.microsoftonedrive/) · [n8n · OneDrive trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.microsoftonedrivetrigger/) · [Microsoft Graph · Item properties](https://learn.microsoft.com/en-us/graph/api/resources/driveitem?view=graph-rest-1.0) · [Microsoft Graph · Changes](https://learn.microsoft.com/en-us/graph/api/driveitem-delta?view=graph-rest-1.0) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Microsoft/OneDrive/test/MicrosoftOneDriveTrigger.node.test.ts)

<a id="connector-17"></a>

## 17. Zoom

**Job** — n8n retrieves meeting details. Zoom exposes transcript availability separately. Draft actions only after authorized access to an actual transcript.

**Start** — Start from a selected past meeting or a scheduled check. The documented Zoom actions do not establish a transcript-ready event.

**Input** — Require meeting ID as text, for example “82400001357”. Supply an occurrence UUID instead to target a particular session. Optional review date is a calendar date.

**Result** — Return meeting topic as text. The separate transcript result gives can_download as a boolean and either a temporary URL or a restriction reason such as “NOT_READY”.

**Watch for** — A recurring meeting number resolves to the latest occurrence for transcripts. A completed meeting can still have a transcript in processing.

**Acceptance case** — Use a two-session series. Target the earlier occurrence with can_download false and reason NOT_READY. Report “Transcript pending” and generate no action items from the later session.

**Evidence** — The public workflow checks cover meeting creation, retrieval, listing, update and deletion. No transcript check was verified.

[n8n · Zoom actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.zoom/) · [Zoom · Meeting and transcript availability](https://developers.zoom.us/docs/api/meetings/) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Zoom/test/workflow/Zoom.workflow.test.ts)

<a id="connector-18"></a>

## 18. Salesforce

**Job** — n8n retrieves an opportunity and supports a separate update. Reviewing prior stages requires opportunity history. A proposed owner change should remain a draft.

**Start** — Poll for opportunity creation or updates. For a new review, start directly with a selected opportunity.

**Input** — Require the opportunity ID as text, for example “006000000000001”. Optional fields to inspect include StageName, Amount, CloseDate and OwnerId.

**Result** — Return the current stage and owner ID as strings, close date as a date and amount as a number when available. Example “Proposal”, 12000 and 2026-12-31. Keep prior values separate.

**Watch for** — Stage history describes deal changes. A new stage does not prove that the owner changed. Missing history is insufficient evidence to reassign a deal.

**Acceptance case** — A deal moves from Proposal to Negotiation with the same owner. Compare the snapshots. Show the stage change, preserve the owner and submit no update.

**Evidence** — Public trigger checks distinguish creation from updates on standard objects. They do not verify opportunity reassignment.

[n8n · Salesforce actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.salesforce/) · [n8n · Salesforce trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.salesforcetrigger/) · [Salesforce · Opportunity fields](https://developer.salesforce.com/docs/platform/field-reference/references/field-reference/salesforce-field-reference-opportunity.html) · [Salesforce · Opportunity history](https://developer.salesforce.com/docs/platform/field-reference/references/field-reference/salesforce-field-reference-opportunityhistory.html) · [Salesforce · Read a record](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_retrieve.htm) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Salesforce/__test__/SalesforceTrigger.node.test.ts)

<a id="connector-19"></a>

## 19. Linear

**Job** — n8n can create an issue. A draft derived from meeting notes is a preview. Only the confirmed action creates a Linear issue.

**Start** — Use a selected meeting note for intake. The Linear Issue event can monitor subsequent changes. An issue comment has its own event.

**Input** — Require a team ID as UUID text and a title such as “Fix missing receipts”. Optional description is text. Optional state and assignee IDs are UUIDs.

**Result** — Return success as a boolean and the new issue ID and title as text when created. Example true and “Fix missing receipts”. Include the team-facing identifier if returned.

**Watch for** — Omitting state lets Linear choose the team default. A team with triage enabled can receive a new issue in Triage instead of Backlog.

**Acceptance case** — Draft one issue from a note for a triage-enabled team. Confirm creation without a state. Expect one new issue in Triage and no assigned user unless team rules provide one.

**Evidence** — Public trigger checks cover team selection across pages and ignoring disabled subscriptions. No draft approval behavior was verified.

[n8n · Linear actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.linear/) · [n8n · Linear trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.lineartrigger/) · [Linear · Issue creation](https://linear.app/developers/graphql) · [Linear · Events](https://linear.app/developers/webhooks) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Linear/test/LinearTrigger.node.test.ts)

<a id="connector-20"></a>

## 20. WhatsApp Business

**Job** — n8n receives WhatsApp events and sends text or template messages. Drafting a response is separate from sending it. Delivery requires subsequent status evidence.

**Start** — Subscribe to Messages. Separate inbound customer messages from status updates for messages already sent.

**Input** — Require a sending phone-number ID as text, recipient number as text, and message body such as “Your order is ready.” Link preview is an optional boolean.

**Result** — An accepted message returns a text identifier beginning with “wamid”. Example “wamid.sample01”. Use that identifier to associate later status events, such as “delivered”.

**Watch for** — Testing and production can compete for one callback address on the same app. Acceptance alone does not confirm delivery.

**Acceptance case** — Receive an order question, approve one reply and record its message ID. Deliver a matching status event. Mark the reply delivered without generating a second response.

**Evidence** — Public checks cover matching subscribed event fields and validating the callback during setup. They do not demonstrate end-to-end message delivery.

[n8n · WhatsApp Business actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.whatsapp/) · [n8n · WhatsApp Business trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.whatsapptrigger/) · [Meta · Send a text message](https://www.postman.com/meta/whatsapp-business-platform/request/8gvd47s/send-text-message) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/WhatsApp/tests/WhatsAppTrigger.node.test.ts)

<a id="connector-21"></a>

## 21. PostgreSQL

**Job** — n8n selects rows and runs queries. For a scoped report, use an authorized read with named output columns. Changes to stored data fall outside this job.

**Start** — Start on demand or on a schedule. The separate Postgres trigger can react to row changes or a database notification. A report does not require a new change listener.

**Input** — Require a report source and filters. Example “Open orders” for account “north” from date 2026-12-01. Optional limit is a positive integer such as 50.

**Result** — Return one record per match with fields such as order ID as text and quantity as an integer. Example order “90071992547409931”, quantity 2. An empty match yields zero rows.

**Watch for** — Large integer identifiers can lose precision when converted to numbers. A capped report also needs a predictable sort order with a tie-breaker.

**Acceptance case** — Give two orders the same timestamp and distinct 17-digit IDs ending in 31 and 32. Sort by timestamp then ID and request one row. Expect the exact ID ending in 31.

**Evidence** — Public trigger checks reject unsupported events and cover cleanup when listening ends. No report-precision test was verified.

[n8n · PostgreSQL actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.postgres/) · [n8n · PostgreSQL trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.postgrestrigger/) · [PostgreSQL · Ordering and limits](https://www.postgresql.org/docs/current/sql-select.html) · [PostgreSQL · Numeric precision](https://www.postgresql.org/docs/current/datatype-numeric.html) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Postgres/test/PostgresTrigger.test.ts)

<a id="connector-22"></a>

## 22. Supabase

**Job** — n8n reads one or many table rows. Restrict the result to customer records visible through the selected project access. No update or deletion is part of this review.

**Start** — Run on request or at a scheduled interval. The documented row actions do not establish a dedicated change trigger.

**Input** — Require table name as text and an identifying condition, such as customer ID 42 in “customers”. Optional schema is text and optional limit is a positive integer.

**Result** — Return matching records with fields defined by the table. Example id 42 as an integer, name “Arbor” as text and active true as a boolean. Zero visible records is a valid list.

**Watch for** — A privileged project connection can bypass normal row restrictions. Verify the actual access context before treating a result as user-scoped.

**Acceptance case** — Use a restricted viewer who can see Arbor but not Birch. Request both customer IDs. Return only Arbor and reveal neither Birch’s details nor whether its record exists.

**Evidence** — The public workflow checks include filtered reads by identifier, combined conditions and a table with a space in its name. They do not establish tenant isolation.

[n8n · Supabase actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.supabase/) · [Supabase · Data access](https://supabase.com/docs/guides/api/securing-your-api) · [Supabase · Row visibility](https://supabase.com/docs/guides/database/postgres/row-level-security) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Supabase/tests/workflow/Supabase.workflow.test.ts)

<a id="connector-23"></a>

## 23. Discord

**Job** — n8n reads one message or a channel history. Summarizing unresolved questions is a separate interpretation. This review sends no message and performs no moderation.

**Start** — Use a scheduled history read or an explicit channel selection. The documented Discord actions do not provide a new-message trigger.

**Input** — Require channel ID as a string, for example “123456789012345678”. Optional page size is an integer from 1 to 100. An optional message ID can bound a provider history page.

**Result** — Return messages with string id and channel_id, author details, timestamp and text content when visible. Example content “When is the release?” Retain the source ID for follow-up.

**Watch for** — A readable channel can still return blank message text because the app lacks message-content access. Empty text alone cannot establish that nobody asked a question.

**Acceptance case** — Read three messages including one visible question, one answer and one known restricted message. Cite only the visible text, flag partial coverage and post nothing.

**Evidence** — The public message-list check covers channel history carrying author details, content and channel identifiers.

[n8n · Discord actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.discord/) · [Discord · Channel messages](https://docs.discord.com/developers/resources/message#get-channel-messages) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Discord/test/v2/node/message/getAll.test.ts)

<a id="connector-24"></a>

## 24. SharePoint

**Job** — n8n downloads a file from a document library. Retrieve only the selected item for review. Renaming, uploading and replacing content are separate actions.

**Start** — Poll the selected document library for changes. Publishing starts with subsequent changes. Use a deliberate inventory read for existing content.

**Input** — Require a site URL or ID, library ID and file ID, all text. Example site “https://example.sharepoint.com/sites/Finance”, library “L7”, item “I58”. Optionally choose a destination label.

**Result** — Return the file contents as bytes with a name and media type when available. Example item “I58” yields a PDF containing 4,096 bytes. Do not expose its temporary download link.

**Watch for** — A connection limited to specific sites may be unable to search the tenant even when the chosen site is accessible. Repeated edits may arrive as a single change.

**Acceptance case** — Grant access only to the test site. Supply its exact URL and select a 4,096-byte PDF. Expect those bytes with no site-wide search, mutation or reusable share link.

**Evidence** — The public download check validates binary output for a selected document.

[n8n · SharePoint actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.microsoftsharepoint/) · [n8n · SharePoint trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.microsoftsharepointtrigger/) · [Microsoft Graph · Download content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0) · [Microsoft Graph · Item properties](https://learn.microsoft.com/en-us/graph/api/resources/driveitem?view=graph-rest-1.0) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Microsoft/SharePoint/test/file/download.test.ts)

<a id="connector-25"></a>

## 25. Zendesk

**Job** — n8n gets a ticket and can update it separately. The first result is a routing recommendation with supporting evidence. Changing a group or sending a reply requires confirmation.

**Start** — A Zendesk ticket rule can notify the workflow when a ticket is created or updated and matches the selected conditions.

**Input** — Require a numeric ticket ID such as 741. A proposed destination group ID is an optional integer. Proposed tags are an optional list of strings.

**Result** — Return ticket ID as an integer, subject and status as text, tags as a list and current assignee ID as an integer or null. Example ticket 741 is open and unassigned.

**Watch for** — Sending an updated tag list through the documented update action replaces the existing set. Preserve unrelated tags when a reviewer approves an addition.

**Acceptance case** — Ticket 741 has tags “renewal” and “vip”. Propose routing to group 31 with “billing”. Preview all three tags. After confirmation expect group 31 and each tag exactly once.

**Evidence** — Public trigger checks cover valid and invalid notifications, stale routing rules and protecting other workflows’ existing rules.

[n8n · Zendesk actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.zendesk/) · [n8n · Zendesk trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.zendesktrigger/) · [Zendesk · Tickets](https://developer.zendesk.com/api-reference/ticketing/tickets/tickets/) · [Zendesk · Ticket triggers](https://developer.zendesk.com/api-reference/ticketing/business-rules/triggers/) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Zendesk/__tests__/ZendeskTrigger.node.test.ts)

<a id="connector-26"></a>

## 26. Stripe

**Job** — n8n retrieves a charge. To match it to an invoice, inspect the separate invoice payment record. This reconciliation does not create a refund or mark an invoice paid.

**Start** — Start with a charge ID or a charge.refunded event. Recheck the current charge before reporting the refunded amount.

**Input** — Require a charge ID as text, for example “ch_sample42”. An optional invoice ID such as “in_sample7” narrows the match. Currency is a short text code.

**Result** — Return integer amount and amount_refunded in minor units, currency as text, refunded as a boolean and payment_intent as an ID or null. Example 10000, 2500, “usd”, false.

**Watch for** — A partial refund can produce a refund event while refunded remains false. An equal amount alone does not identify an invoice. Compare the payment reference.

**Acceptance case** — Two invoices have the same amount. Only one payment references “pi_sample42”. With 2,500 of 10,000 cents refunded, identify that invoice and report a partial refund with 7,500 cents remaining on the charge.

**Evidence** — Public trigger checks cover filtering event types and accepting valid signatures while rejecting invalid ones when verification is configured.

[n8n · Stripe actions](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.stripe/) · [n8n · Stripe trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.stripetrigger/) · [Stripe · Charge fields](https://docs.stripe.com/api/charges/object) · [Stripe · Invoice payments](https://docs.stripe.com/api/invoice-payment/object) · [Stripe · Event types](https://docs.stripe.com/api/events/types) · [n8n · Public behavior tests](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Stripe/__tests__/StripeTrigger.node.test.ts)

<a id="connector-27"></a>

## 27. Shopify

**Job** — n8n can retrieve an order by ID. Use that record to prepare a customer reply. Sending or refunding requires a separate action.

**Start** — Start from an order ID in a support request. A scheduled lookup checks the latest state.

**Input** — Order ID as a string of digits, for example 730441. Optionally request a subset of fields.

**Result** — Order ID and display name as text, payment status as text and fulfillment status as nullable text. Example #1052, paid, unfulfilled.

**Watch for** — Standard access usually covers only the last 60 days. An older record outside that window is not proof the order never existed.

**Acceptance case** — Look up paid order 730441 with no fulfillment. Draft “paid, awaiting shipment”. An inaccessible older order must go to review without a shipment claim.

**Evidence** — The public order workflow includes retrieval of one order and a separate list operation.

[n8n Shopify capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.shopify/) · [Shopify order access and fields](https://shopify.dev/docs/api/admin-rest/latest/resources/order) · [Shopify current order lookup](https://shopify.dev/docs/api/admin-graphql/latest/queries/order) · [n8n public behavior tests for Shopify](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Shopify/test/workflow/requests.workflow.json)

<a id="connector-28"></a>

## 28. Figma

**Job** — n8n’s beta trigger receives team file events. Fetch the selected frame separately for a build comparison. The event alone contains no visual diff.

**Start** — A designer saves a named file version. Ignore connection checks and ordinary edits for this workflow.

**Input** — Team ID as text, event FILE_VERSION_UPDATE and an optional frame ID such as 12:6 for comparison.

**Result** — File key, version ID, label and creation time as strings. A frame lookup can then return the selected node. Example Checkout, version 780, label Review.

**Watch for** — A newer edit can change the current design before the comparison starts. Retrieve the version named by the event.

**Acceptance case** — Deliver a connection check and a named version 780, then edit the file again. Expect one comparison against 780 and none for the check.

**Evidence** — Public trigger tests distinguish connection checks from verified events and reject failed verification.

[n8n Figma capabilities](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.figmatrigger/) · [Figma webhook event fields](https://developers.figma.com/docs/rest-api/webhooks-events/) · [Figma versioned file reads](https://developers.figma.com/docs/rest-api/file-endpoints/) · [n8n public behavior tests for Figma](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Figma/test/FigmaTrigger.test.ts)

<a id="connector-29"></a>

## 29. Google Slides

**Job** — n8n can read a presentation and replace matching text. Make a separate copy before filling a reusable report template.

**Start** — Start after approval of a reporting snapshot or on a recurring reporting date.

**Input** — Presentation ID as text plus search and replacement strings such as {{period}} and Q3. Optionally match case.

**Result** — The presentation ID and the number of replacements per request. Example two matching headings become Q3 and the count is 2.

**Watch for** — Replacement can affect every match. A missing tag can leave a report incomplete despite a successful request.

**Acceptance case** — Use a copy with two {{period}} tags and no {{total}}. Expect counts of 2 and 0, flag the missing total and preserve the original.

**Evidence** — A public workflow exercises presentation creation, slide retrieval, text replacement and thumbnail retrieval.

[n8n Google Slides capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googleslides/) · [Slides template merging](https://developers.google.com/workspace/slides/api/guides/merge) · [Slides replacement counts](https://developers.google.com/workspace/slides/api/reference/rest/v1/presentations/response) · [n8n public behavior tests for Google Slides](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/Slides/test/slides.workflow.json)

<a id="connector-30"></a>

## 30. Dropbox

**Job** — n8n lists a folder and can download selected files. Listing alone produces a manifest, with no transfer or sharing.

**Start** — Poll an approved delivery folder on schedule or list it on demand.

**Input** — Folder path as text such as /Delivery/May. Optional recursive and return-all flags are booleans.

**Result** — File and folder entries have a type, name and path. Files can carry a revision and integer byte count. Example a 4200-byte receipt at revision 8.

**Watch for** — More entries can follow an apparently full first page. Folder entries must stay out of the file count.

**Acceptance case** — List two pages containing one folder and three files, including two named Receipt in different paths. Expect three distinct delivery items and no shared links.

**Evidence** — The public workflow includes listing, downloading, creating a folder and moving files. It does not establish this pagination case.

[n8n Dropbox capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.dropbox/) · [Dropbox folder listing and cursors](https://developers.dropbox.com/dbx-file-access-guide) · [n8n public behavior tests for Dropbox](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Dropbox/test/workflow/requests.workflow.json)

<a id="connector-31"></a>

## 31. Asana

**Job** — n8n can create a task, assign it and add it to a project. Converting meeting notes into a confirmed owner remains a workflow decision.

**Start** — Create after an action item is confirmed. A later Asana event can initiate an independent status check.

**Input** — Workspace ID and task name as strings, such as 410 and Review quote. Optional assignee ID, project IDs and due-on date 2027-01-12.

**Result** — New task ID and name as strings. Read back assignee and due date when needed. Example task 851 assigned to 29.

**Watch for** — Workspace membership is fixed on creation. Resolve an assignee by ID before writing when two people share a name.

**Acceptance case** — Two owners named Lee appear in different workspaces. Hold until owner 29 in workspace 410 is confirmed, then expect one assigned task in 410.

**Evidence** — A public workflow covers task creation, retrieval and adding a task to a project.

[n8n Asana capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.asana/) · [Asana task creation and workspace rules](https://developers.asana.com/reference/createtask) · [Asana task fields](https://developers.asana.com/docs/tasks) · [n8n Asana events](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.asanatrigger/) · [n8n public behavior tests for Asana](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Asana/test/workflow/workflow.json)

<a id="connector-32"></a>

## 32. ClickUp

**Job** — n8n can create a task in a list with an owner and due date. The workflow decides which list owns the work.

**Start** — Start from approved intake or a task status change. Limit the trigger to the intake list to prevent self-routing.

**Input** — Destination list ID as a number and name as text, such as 840 and Check proofs. Optional numeric assignee IDs, due date in milliseconds and a due-time flag.

**Result** — Created task ID as text plus name, list, assignees and due date if set. Example task c91 assigned to user 31 in list 840.

**Watch for** — A date without a time defaults to 4 a.m. in the creator’s time zone. Display it as a calendar date when no time was requested.

**Acceptance case** — Create Check proofs due Monday without a time. Verify the owner sees Monday without a timed deadline, and a destination-list update creates no second task.

**Evidence** — The public workflow includes creating a task, fetching it, updating it and changing a custom field.

[n8n ClickUp capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.clickup/) · [ClickUp create task fields](https://developer.clickup.com/reference/createtask) · [ClickUp date and time behavior](https://developer.clickup.com/docs/general-time) · [n8n ClickUp status events](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.clickuptrigger/) · [n8n public behavior tests for ClickUp](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/ClickUp/__tests__/workflow/workflow.json)

<a id="connector-33"></a>

## 33. Trello

**Job** — n8n supports reading and updating a card. Moving it means changing the list on the existing card. Approval is a separate workflow step.

**Start** — On approval or a watched board event, re-read the current card before moving it.

**Input** — Card ID and destination list ID as strings. Optionally supply expected source list ID and position. Example move card ending 47 from Review to Ready.

**Result** — Same card ID and updated list ID as strings, with optional position. Example card 47 now belongs to Ready.

**Watch for** — Labels and list names can repeat. If the card has moved since approval, reconcile against the current list ID.

**Acceptance case** — Approve a move from Review to Ready, deliver the approval twice, then read back the card. Expect one card in Ready and no second move.

**Evidence** — The public workflow contains card retrieval and update. The duplicate-approval rule is a proposed check.

[n8n Trello capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.trello/) · [Trello card updates and list selection](https://developer.atlassian.com/cloud/trello/rest/api-group-cards/) · [n8n Trello trigger](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.trellotrigger/) · [n8n public behavior tests for Trello](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Trello/test/workflow/requests.workflow.json)

<a id="connector-34"></a>

## 34. Confluence

**Job** — n8n can look up a page and return its content as plain text. A summary is a separate step that should preserve a link to the source.

**Start** — On a scheduled review, read selected pages or run after someone supplies a page reference.

**Input** — Page ID as text or a page URL. Optional body format and version number. Example page 3091 as plain text.

**Result** — Page ID, title, version number and body. Example page 3091, Pricing decision, version 7 with a two-row decision table.

**Watch for** — A page may have an empty or unreadable body. Treat missing content as an evidence gap, not as a decision to proceed.

**Acceptance case** — Read a table containing two decisions and distinct owners. Keep the row associations. A page with no readable content must yield a review flag instead of a recap.

**Evidence** — Public tests cover ID and URL lookups, plain text extraction, table cell separation and malformed or missing bodies.

[n8n Confluence capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.confluence/) · [Confluence page retrieval](https://developer.atlassian.com/cloud/confluence/rest/v2/api-group-page/) · [n8n public behavior tests for Confluence](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Confluence/test/actions/page/get.operation.test.ts)

<a id="connector-35"></a>

## 35. GitLab

**Job** — The n8n trigger supports merge request and pipeline events. Its standard actions omit merge request pipeline lookup. Use GitLab’s separate lookup for current results.

**Start** — Listen for merge request changes and pipeline updates. Refresh the current head before presenting a result.

**Input** — Project ID and project-local merge request number as integers, such as 82 and 14. Optionally constrain by expected commit identifier.

**Result** — Pipeline records with numeric ID and text status, commit identifier and link. Example pipeline 501 is running for the current head.

**Watch for** — Pipeline results for an earlier commit can arrive after a new push. An older success does not clear the current change.

**Acceptance case** — For request 14, deliver an old success after the current pipeline starts. Show the current run as running. Ignore a matching request number in project 83.

**Evidence** — Public trigger tests cover verified delivery and a previously registered webhook disappearing. Pipeline correlation is a separate requirement.

[n8n GitLab capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.gitlab/) · [GitLab merge request pipeline listing](https://docs.gitlab.com/api/merge_requests/#list-merge-request-pipelines) · [n8n GitLab events](https://docs.n8n.io/integrations/builtin/trigger-nodes/n8n-nodes-base.gitlabtrigger/) · [GitLab event semantics](https://docs.gitlab.com/user/project/integrations/webhook_events/) · [n8n public behavior tests for GitLab](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Gitlab/__tests__/GitlabTrigger.test.ts)

<a id="connector-36"></a>

## 36. Amazon S3

**Job** — n8n can download one object as binary data. Staging the result elsewhere is a separate operation.

**Start** — On an approved request or scheduled inventory check, retrieve a known object key.

**Input** — Bucket and full object key as text, for example report-archive and reviews/may. Optionally request a specific object version where available.

**Result** — Object bytes with available size and media type. Example 240 bytes of plain text from the selected key.

**Watch for** — An inaccessible or missing key can produce access denied when listing permission is absent. Avoid reporting a definite deletion.

**Acceptance case** — Download reviews/may containing 240 bytes and verify the exact content. Reject a folder selection. Record an access denial as unavailable without claiming deletion.

**Evidence** — Public tests cover binary downloads, dotted bucket names, directory rejection and mixed batch outcomes.

[n8n Amazon S3 capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.awss3/) · [Amazon S3 object retrieval](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html) · [n8n public behavior tests for Amazon S3](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Aws/S3/test/V2/AwsS3.node.operation.test.ts)

<a id="connector-37"></a>

## 37. BigQuery

**Job** — n8n supports running a query and inserting records. This reporting workflow uses only the read action.

**Start** — Start on a reporting schedule or when an authorized analyst requests a refresh.

**Input** — Project ID and report query as strings. Optional typed date parameter, job location and maximum billed bytes. Example project retail-east, reporting date 2027-01-12.

**Result** — Rows with named fields, for example region East and 15 orders. Job metadata can include a completion flag, job ID and continuation token.

**Watch for** — A wait timeout can leave a job running. Continue checking that job before interpreting a missing first page as zero activity.

**Acceptance case** — A pending job finishes with two result pages of 12 and 3 orders. Expect 15 total from one job. A billing-limit error must leave the previous report intact.

**Evidence** — The public workflow exercises a query with parameters. The billing and pending-job checks here are additional acceptance cases.

[n8n BigQuery capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.googlebigquery/) · [BigQuery query results and job controls](https://cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query) · [n8n public behavior tests for BigQuery](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/Google/BigQuery/test/v2/node/executeQuery.queryParameters.workflow.json)

<a id="connector-38"></a>

## 38. MySQL

**Job** — n8n can select filtered rows and sort or limit them for a report. This scope leaves every source row unchanged.

**Start** — Poll during a scheduled report refresh or run a bounded read on demand.

**Input** — Table name as text, for example orders. Optional selected columns, status filter, sort columns and integer row limit. Example paid orders, newest first, limit 2.

**Result** — A list of records containing selected fields only. Example order ID 52 and amount 18.50. An empty list means no rows matched.

**Watch for** — Equal sort values can change which rows appear within a limit. Add a unique secondary sort key to keep a stable cut.

**Acceptance case** — Three paid orders 51, 52 and 53 share the latest timestamp. Sort newest first and then by descending ID. Two refreshes must each return 53 and 52.

**Evidence** — Public tests exercise row selection, rejection of invalid filters and validation of sort direction.

[n8n MySQL capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.mysql/) · [MySQL ordering and row limits](https://dev.mysql.com/doc/refman/8.4/en/limit-optimization.html) · [n8n public behavior tests for MySQL](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/MySql/test/v2/operations.test.ts)

<a id="connector-39"></a>

## 39. Sentry

**Job** — n8n reads an event or an existing issue. Preparing a ticket in another tracker is separate from changing the Sentry issue.

**Start** — Poll unresolved issues for a project or follow an event reference supplied by an alert.

**Input** — Issue ID as text, for example 8102, with organization context. For individual events use the project and event ID. Optionally select an environment.

**Result** — Issue ID, short label, title, status and link. An event carries an event ID and a group ID. Example checkout error events grouped under 8102.

**Watch for** — Many individual events may represent one underlying issue. Use the issue identity for grouping and keep event IDs for evidence.

**Acceptance case** — Two events share group 8102 and a third belongs to 8103. Produce two reviewable ticket drafts with evidence counts 2 and 1. Publish neither automatically.

**Evidence** — The public workflow exercises event lookup and issue retrieval, listing and update. It does not verify external ticket creation.

[n8n Sentry capabilities](https://docs.n8n.io/integrations/builtin/app-nodes/n8n-nodes-base.sentryio/) · [Sentry issue retrieval](https://docs.sentry.io/api/events/retrieve-an-issue/) · [Sentry event and group identifiers](https://docs.sentry.io/api/events/retrieve-an-event-for-a-project/) · [n8n public behavior tests for Sentry](https://github.com/n8n-io/n8n/blob/0caa2266801a1433453df1ccf1aa6cd81897819a/packages/nodes-base/nodes/SentryIo/__tests__/workflow/requests.workflow.json)

<a id="connector-40"></a>

## 40. Datadog

**Job** — List monitors and their current state.

**Start** — On demand or on a schedule, within the connected Datadog site.

**Input** — GET /api/v1/monitor with optional name filter text and page number starting at zero.

**Result** — Monitors with numeric id, name and overall_state text. Preserve an empty list.

**Watch for** — A tag shared by multiple monitors is not an identity. A denied read is not an empty result.

**Acceptance case** — Return two same-name monitors with different ids and states, then a denied request. Expect two distinct rows followed by a permission failure.

**Evidence** — Directory listing only. No first-party node or corresponding tests verified. The operation follows Datadog’s API.

[n8n directory](https://n8n.io/integrations/datadog/) · [Provider reference](https://docs.datadoghq.com/api/latest/monitors/#get-all-monitors)

<a id="connector-41"></a>

## 41. Intercom

**Job** — Find contacts for an email address.

**Start** — On demand before a support handoff.

**Input** — POST /contacts/search with an email equality predicate and optional starting_after cursor.

**Result** — Contact ids, email and role for each match, plus a next cursor when supplied.

**Watch for** — Multiple contacts can share an address. Do not silently merge a lead into a user.

**Acceptance case** — Search a plus-address with one lead and one user. Expect both ids, no write and no address normalization.

**Evidence** — The directory describes company and lead operations. A public suite exercises workflow requests. Contact search is a Smithers choice.

[n8n directory](https://n8n.io/integrations/intercom/) · [Provider reference](https://developers.intercom.com/docs/references/rest-api/api.intercom.io/contacts/searchcontacts) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Intercom/__tests__/Intercom.workflow.test.ts)

<a id="connector-42"></a>

## 42. QuickBooks Online

**Job** — Read a single invoice.

**Start** — On demand in one authorized company.

**Input** — GET /v3/company/{realmId}/invoice/{invoiceId} with both ids as text.

**Result** — Invoice Id, display DocNumber, TotalAmt and Balance as amounts and CurrencyRef when present.

**Watch for** — The display number differs from the invoice id. Scope the connection to the company.

**Acceptance case** — Read invoice 17 with total 120 and balance 20. Expect 20 outstanding. Reuse id 17 with another company and expect no cross-company result.

**Evidence** — n8n supports reading, creating and sending invoices. The linked suite runs workflow request checks.

[n8n directory](https://n8n.io/integrations/quickbooks-online/) · [Provider reference](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/invoice) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/QuickBooks/test/workflow/QuickBooks.workflow.test.ts)

<a id="connector-43"></a>

## 43. Typeform

**Job** — Receive a submitted form response.

**Start** — Verified form_response webhook for a configured form.

**Input** — event_id and form_response containing form_id, token and a list of typed answers keyed by field.id.

**Result** — Form id, response token and typed answers. Preserve absent answers separately from false or zero.

**Watch for** — Forms change order. Match stable field ids. Ignore a repeated delivery for the same response.

**Acceptance case** — Deliver one submission twice with a false checkbox, a zero number and an omitted optional field. Expect one result retaining both values.

**Evidence** — n8n’s trigger checks for an existing subscription and creates one when missing. Its public tests exercise both paths.

[n8n directory](https://n8n.io/integrations/typeform-trigger/) · [Provider reference](https://www.typeform.com/developers/webhooks/example-payload/) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Typeform/test/TypeformTrigger.node.test.ts)

<a id="connector-44"></a>

## 44. Calendly

**Job** — Receive booking changes.

**Start** — Verified invitee.created or invitee.canceled event for the connected scope.

**Input** — Event type and payload containing invitee uri, event URI and optional rescheduled flag.

**Result** — Invitee and event URIs, change type and reschedule state.

**Watch for** — A reschedule can cancel one invitation and create another. Keep each transition and suppress exact duplicates.

**Acceptance case** — Replay cancellation of A twice then creation of B. Expect two separate transitions in order.

**Evidence** — n8n offers an invitee trigger. Public checks cover user and organization scopes and HTTPS callback requirements.

[n8n directory](https://n8n.io/integrations/calendly-trigger/) · [Provider reference](https://developer.calendly.com/receive-data-from-scheduled-events-in-real-time-with-webhook-subscriptions) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Calendly/test/CalendlyTrigger.node.test.ts)

<a id="connector-45"></a>

## 45. Twilio

**Job** — Submit one SMS.

**Start** — After approval of recipient, sender and text.

**Input** — POST /2010-04-01/Accounts/{accountSid}/Messages.json with form fields To and From in international format and Body text.

**Result** — Message sid and provider status. A queued message has no delivery proof.

**Watch for** — A timeout after submission leaves the send uncertain. Never submit a second copy automatically.

**Acceptance case** — Return a queued sid, then simulate loss of a different send response. Expect queued for the first, unknown outcome for the second, one call each.

**Evidence** — n8n supports SMS sending. The linked workflow suite checks requests. Separate trigger tests cover accepted and rejected signatures.

[n8n directory](https://n8n.io/integrations/twilio/) · [Provider reference](https://www.twilio.com/docs/messaging/api/message-resource) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Twilio/test/workflow/Twilio.workflow.test.ts)

<a id="connector-46"></a>

## 46. SendGrid

**Job** — Submit a plain text email.

**Start** — After approval of the exact envelope and content.

**Input** — POST /v3/mail/send with personalizations containing a to list, from email, subject and text/plain content.

**Result** — HTTP 202 acceptance with optional message identifier. Delivery remains unconfirmed.

**Watch for** — Successful submission may have no body. A failed validation must not look like acceptance.

**Acceptance case** — Use a plus-address and a subject with punctuation. Return 202 without a body, then 400. Expect accepted and rejected respectively.

**Evidence** — n8n supports email sending and contact lookup. Public checks include mail and special characters in email addresses.

[n8n directory](https://n8n.io/integrations/sendgrid/) · [Provider reference](https://www.twilio.com/docs/sendgrid/api-reference/mail-send/mail-send) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/SendGrid/test/SendGrid.node.test.ts)

<a id="connector-47"></a>

## 47. WordPress

**Job** — Create an unpublished draft.

**Start** — After approval on a specific site.

**Input** — POST /wp-json/wp/v2/posts with title and content text and status fixed to draft.

**Result** — Post id, draft status and optional link.

**Watch for** — Reject any request to publish through this operation. Treat an unexpected published response as an uncertain write.

**Acceptance case** — Create a draft titled Launch. Expect exactly one draft id. Supply publish status and expect rejection before contact.

**Evidence** — n8n exposes post creation and editing. The public suite exercises post workflows.

[n8n directory](https://n8n.io/integrations/wordpress/) · [Provider reference](https://developer.wordpress.org/rest-api/reference/posts/) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Wordpress/__tests__/workflow/post/post.test.ts)

<a id="connector-48"></a>

## 48. LinkedIn

**Job** — Publish a text post.

**Start** — After approval for the chosen person or organization.

**Input** — POST /rest/posts with author URN, nonempty commentary, visibility, distribution and published lifecycle. Supply a supported API version.

**Result** — Created post identifier from the x-restli-id header.

**Watch for** — Author permissions vary. A successful status without the identifier needs reconciliation before another attempt.

**Acceptance case** — Preserve punctuation and Unicode in the post. Expect the returned header id. Reject blank commentary without sending.

**Evidence** — n8n supports post creation. Public checks cover missing or empty text and preservation of special characters.

[n8n directory](https://n8n.io/integrations/linkedin/) · [Provider reference](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/posts-api) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/LinkedIn/LinkedIn.node.test.ts)

<a id="connector-49"></a>

## 49. YouTube

**Job** — Look up video metadata.

**Start** — On demand for selected video ids.

**Input** — GET /youtube/v3/videos with part=snippet and a comma-separated list of one to fifty video ids.

**Result** — Items with id and snippet title and channelId. Identify unavailable ids by comparing the request with returned ids.

**Watch for** — Results can be incomplete or out of order. Missing ids do not establish deletion.

**Acceptance case** — Request A, B and C. Return C and A. Expect titles attached to the correct ids and B marked unavailable.

**Evidence** — n8n offers video, playlist and channel operations. The linked suite covers those resources.

[n8n directory](https://n8n.io/integrations/youtube/) · [Provider reference](https://developers.google.com/youtube/v3/docs/videos/list) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Google/YouTube/__test__/node/YouTube.node.test.ts)

<a id="connector-50"></a>

## 50. Google Analytics

**Job** — Read a GA4 report.

**Start** — On demand or at the end of a reporting window.

**Input** — POST /v1beta/properties/{propertyId}:runReport with dateRanges, named metrics and optional named dimensions.

**Result** — Ordered dimensionHeaders and metricHeaders, row values as text and total rowCount.

**Watch for** — Read values by header position. A count can exceed the page length. Keep a numeric zero distinct from missing data.

**Acceptance case** — Return two metrics in reversed header order with one zero. Expect accurate labels and retained zero even with a single row.

**Evidence** — n8n exposes GA4 report retrieval and has public checks for the reporting operation.

[n8n directory](https://n8n.io/integrations/google-analytics/) · [Provider reference](https://developers.google.com/analytics/devguides/reporting/data/v1/rest/v1beta/properties/runReport) · [n8n public checks](https://github.com/n8n-io/n8n/blob/master/packages/nodes-base/nodes/Google/Analytics/test/v2/GoogleAnalyticsV2.node.test.ts)
