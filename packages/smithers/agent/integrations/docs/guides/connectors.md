# Connector actions

Use the provider SDK from the Smithers library catalog, `@smthrs/integrations/Connectors`. Each entry has one action and a one-action workflow. Use the action in a larger plan or expose the same workflow through a host. The fifty entries below are the initial operations. Follow-up steps such as posting a review, provisioning a connection or reconciling an invoice are separate.

## Host contract

1. Select operations authorized for the active principal and account. Supply an isolated context per account. Provide `Connections` with the authenticated `principal`, a stored `connection(id)` lookup, an `authorize` policy and a credential resolver called `resolve`. Use immutable IDs for accounts. For a restricted allowlist supply `target(connection, request)` to derive a single container from the complete provider plan. Reject ambiguous or mixed targets. Missing target mapping denies narrow grants. A stored API base URL must match the resolved URL exactly. The resolver selects an authenticated Effect HTTP client and a trusted base URL with any required tenant and API version prefix. Enforce container allowlists, destination and granted scopes at that boundary. Never let a caller configure the origin or credentials. The host is responsible for signing, token refresh and required version headers.
2. Provide `transport` with that service, then provide `layer` with the resulting host. A write requires the account's approval function to authorize the exact request, including target and content. Omitted approval denies it. Limit response bodies and deadlines per account. Redirects are refused. SharePoint hosts must supply a scoped download proxy if the provider requires a redirect.
3. Supply database reports separately as named, parameterized read-only operations. The report port accepts the PostgreSQL open-orders filter and the MySQL paid-orders limit. BigQuery needs an authorized reporting dataset. Event hosts supply a bounded, signature-verified delivery through `verifiedEvent` after routing by connection and signed-body identity. A missing port denies the call. Never pass a caller's arbitrary event as authenticated.
4. Register each selected workflow's `registration` with the same action implementation table and FlowRuntime as its caller. Call `entry.action.call({ connection, input })` from a plan or `entry.execute({ connection, input }, executionId)` for a top-level run. The host owns a stable, unique execution ID per principal, connection and invocation. Bind each identity to immutable inputs. Reuse it only for replay. An intentional fresh run needs a new ID.
5. For code mode, select authorized descriptors from `toBindings([{ id, provider }])` and pass each to `FlowBinding.make` from `@smthrs/harness/FlowBinding`. Supply the same `Connections` context to the handler even with a mock host. Bind one account per provider. The model supplies only `{ input }`. The binding rechecks access before any durable replay. Bind an MCP tool to that same named workflow. Project skills should resolve the workflow and call it by name. Do not inline the provider operation. Only the host supplies the durable call identity. The package does not start an MCP server or install a skill on import.

Each input is an object under `input`. Examples are synthetic. Results are JSON records, with byte arrays encoded as octets at the journal boundary. A lost response to a write leaves its outcome unknown. Reconcile before resubmitting. The engine owns retries. The transport never retries.

## Simulation

Use `mockHost().layer` in place of the account transport. The default checks the entire request against the corresponding example before returning its reply. Give `mockHost({ script })` a per-service sequence of replies and failures to model changes over time. An exhausted sequence fails. Inspect the returned `calls` Effect to verify ordering and counts. Keep this layer scoped to simulation. For example, the Google Sheets sample has a repeated key so a client can test disambiguation.

## Operations

The example keys below include optional fields. See the exported `examples` for complete request and reply examples, including pagination and provider statuses.

| Workflow                                          | Access | Example input keys                                                         |
| ------------------------------------------------- | ------ | -------------------------------------------------------------------------- |
| `connectors.google-sheets.readRows`               | read   | spreadsheetId, sheetName, keyColumn, range, keyValue                       |
| `connectors.gmail.getThread`                      | read   | mailbox, threadId                                                          |
| `connectors.slack.listReplies`                    | read   | channelId, ts, limit                                                       |
| `connectors.google-drive.searchFiles`             | read   | folderId, query, driveId                                                   |
| `connectors.github.getPullRequest`                | read   | owner, repo, number                                                        |
| `connectors.notion.searchPages`                   | read   | query                                                                      |
| `connectors.google-calendar.listEvents`           | read   | calendarId, timeMin, timeMax, expandRecurring                              |
| `connectors.telegram.sendMessage`                 | write  | chatId, text, replyToMessageId, topicId                                    |
| `connectors.microsoft-outlook.listMessages`       | read   | mailbox, folder, pageSize, fields, conversationId                          |
| `connectors.jira-software.createIssue`            | write  | projectKey, issueType, summary, description, labels, assigneeId, parentKey |
| `connectors.google-docs.readDocument`             | read   | documentId, includeTabsContent                                             |
| `connectors.hubspot.getContactDealAssociations`   | read   | email                                                                      |
| `connectors.airtable.updateRecord`                | write  | baseId, tableId, recordId, fields, typecast                                |
| `connectors.microsoft-teams.listReplies`          | read   | teamId, channelId, messageId, limit                                        |
| `connectors.microsoft-excel.listTableRows`        | read   | workbookId, worksheetId, tableId, limit                                    |
| `connectors.microsoft-onedrive.listDriveDelta`    | read   | driveId, folderId, cursor                                                  |
| `connectors.zoom.getMeetingTranscript`            | read   | occurrenceUuid                                                             |
| `connectors.salesforce.getOpportunity`            | read   | opportunityId, fields                                                      |
| `connectors.linear.createIssue`                   | write  | teamId, title, description                                                 |
| `connectors.whatsapp-business-cloud.sendText`     | write  | phoneNumberId, to, body, previewUrl                                        |
| `connectors.postgres.runReport`                   | read   | account, since, limit                                                      |
| `connectors.supabase.getCustomer`                 | read   | id                                                                         |
| `connectors.discord.listMessages`                 | read   | channelId, limit                                                           |
| `connectors.microsoft-sharepoint.downloadFile`    | read   | driveId, itemId                                                            |
| `connectors.zendesk.getTicket`                    | read   | id                                                                         |
| `connectors.stripe.retrieveCharge`                | read   | chargeId                                                                   |
| `connectors.shopify.getOrder`                     | read   | orderId                                                                    |
| `connectors.figma-trigger-beta.getFileNodes`      | read   | fileKey, nodeId, version                                                   |
| `connectors.google-slides.replaceAllText`         | write  | presentationId, text, replaceText, matchCase                               |
| `connectors.dropbox.listFolder`                   | read   | path, recursive                                                            |
| `connectors.asana.createTask`                     | write  | workspace, name, assignee, projects, dueOn                                 |
| `connectors.clickup.createTask`                   | write  | listId, name, assignees, dueDate                                           |
| `connectors.trello.moveCard`                      | write  | cardId, listId, position                                                   |
| `connectors.confluence.readPage`                  | read   | pageId                                                                     |
| `connectors.gitlab.listMergeRequestPipelines`     | read   | projectId, mergeRequestIid, sha                                            |
| `connectors.aws-s3.getObject`                     | read   | bucket, key, versionId                                                     |
| `connectors.google-bigquery.queryOrdersByRegion`  | read   | projectId, reportDate, location, maximumBytesBilled                        |
| `connectors.mysql.reportRecentPaidOrders`         | read   | limit                                                                      |
| `connectors.sentryio.getIssue`                    | read   | organization, issueId                                                      |
| `connectors.datadog.listMonitors`                 | read   | page, name                                                                 |
| `connectors.intercom.searchContacts`              | read   | email                                                                      |
| `connectors.quickbooks-online.getInvoice`         | read   | realmId, invoiceId                                                         |
| `connectors.typeform-trigger.receiveFormResponse` | event  | formId                                                                     |
| `connectors.calendly.receiveInviteeChange`        | event  | organization                                                               |
| `connectors.twilio.sendSms`                       | write  | accountSid, to, from, body                                                 |
| `connectors.sendgrid.sendEmail`                   | write  | to, from, subject, text                                                    |
| `connectors.wordpress.createDraft`                | write  | title, content                                                             |
| `connectors.linkedin.createPost`                  | write  | author, commentary, visibility                                             |
| `connectors.youtube.listVideos`                   | read   | ids                                                                        |
| `connectors.google-analytics.runReport`           | read   | property, dateRanges, metrics, dimensions                                  |
