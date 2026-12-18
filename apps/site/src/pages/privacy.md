---
layout: ../layouts/Legal.astro
title: Privacy Policy
description: What Smithers collects, why, and who processes it.
updated: December 18, 2026
---

<!-- COUNSEL REVIEW PENDING: draft by Tevm Inc., 2026-09-25. Not reviewed by a lawyer. -->

**Tevm Inc.**, a Delaware corporation doing business as **Smithers**, runs smithers.sh and Smithers Cloud. This policy says what we collect, why, and who else handles it. We do not sell personal information.

## What we collect

| Data | Source | Why |
| --- | --- | --- |
| GitHub or email identity: username, name, email, avatar | You, when you sign in | Your account |
| Repositories you connect | GitHub, with the access you grant | Running the work you ask for |
| Prompts, chat messages, run logs and agent output | You and the Service | Running and showing your work |
| Billing details: plan, invoices, the last four digits of your card | Stripe | Payment. We never see full card numbers |
| Usage: model calls, credit used, sandbox time | The Service | Metering, limits and billing |
| Technical logs: IP address, browser, errors | Your browser and our servers | Security and debugging |

## Smithers CI invitations and inquiries

We use your email and public GitHub repository URL to review your [Cloud invitation request](https://ci.smithers.sh/invite) and contact you about it. For consulting inquiries, we use your name, email, service selection and message to respond. Cloudflare stores these forms privately for 90 days after each record was last saved. Email [support@smithers.sh](mailto:support@smithers.sh) to withdraw a request.

To measure how people use the CI site, we count steps such as requesting an invitation using a daily hash of a random browser identifier. The site skips this measurement when your browser sends Do Not Track or Global Privacy Control. When processing activity, we remove records older than the current day and the preceding 30 days.

## How your code is handled

Cloud forks use a workspace that loads repository files on demand and keeps fork edits separately. We store build results and output files to reuse them across your paid forks of the same source workspace. We record session times, credit reservations, payment references, taxes, refunds, disputes and adjustments to calculate your balance and resolve billing issues. Stripe processes card payments.

When you connect a repository, Smithers keeps a copy of it with Code Storage, our Git host. When you run work on a branch, Smithers clones it into an isolated sandbox: a Cloudflare Container for that branch. Agents read and change the code there. The parts of your code and prompts that a task needs are sent to a model provider to produce the result. Changes reach your repository only when you or the workflow you started pushes them.

## Subprocessors

| Company | What they do for us |
| --- | --- |
| Anthropic | Runs AI models on prompts and code |
| OpenAI | Runs AI models on prompts and code |
| Stripe | Payments and subscriptions |
| Resend | Delivers internal CI notification emails. Inquiry alerts contain receipt references and exclude submitted form content. |
| Cloudflare | Website, edge network, request routing, application servers and the sandboxes that run your code |
| Neon | Databases: accounts, conversations and run records |
| Code Storage (Pierre) | Git hosting for the copies of the repositories you connect |
| Google Cloud (GCP) | Stores records kept from an earlier version of the Service. It no longer runs the Service |
| GitHub | Sign-in and access to the repositories you connect |

Under their API terms, Anthropic and OpenAI do not train models on API data by default.

## Retention and deletion

We keep your data while your account is open. Email [support@smithers.sh](mailto:support@smithers.sh) to get a copy of your data or to delete your account. We delete account data within 30 days of a deletion request, except records we must keep by law, such as payment and tax records. A sandbox keeps its copy of your code while its workspace exists, including while it sleeps; deleting the workspace or your account deletes it.

## Your rights

Depending on where you live, you may have the right to access, correct, delete or export your personal information, and to object to some processing. Email us to use any of these rights. We will not treat you differently for using them.

## Security

We use encryption in transit, isolated sandboxes, scoped access tokens and access controls. No system is perfectly secure; report security issues through [GitHub private vulnerability reporting](https://github.com/smithersai/smithers/security/advisories/new).

## Children

The Service is not for anyone under 18.

## Changes

We will post changes here and email you about material ones.

## Contact

Tevm Inc. (d/b/a Smithers) · [support@smithers.sh](mailto:support@smithers.sh)
