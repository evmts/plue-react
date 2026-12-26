---
title: "Settings"
summary: "Choose your models, alert destinations and sandbox limits."
---

In the separate Smithers web app (`apps/mvp`), open **Settings** at `/app/settings` on your organization's deployment. Your model is personal; deployment controls appear for an Admin.

## Your model

Anyone signed in can save their own model connections. Under **Your model**, choose **Add**, then the kind of connection:

| Kind | What you enter |
| --- | --- |
| API key | A **Protocol** (OpenAI-compatible or Anthropic-compatible), the provider's **Base URL**, your **Key** and a model for each tier |
| Kimi K3 | Your Moonshot **Key** |
| Claude subscription | The **Token** that `claude setup-token` prints |
| Codex subscription | Choose **Link**, then enter the code shown at OpenAI |
| Jev | Your Vercel AI Gateway **Key** |

An API key can name a model for each tier:

| Tier | Used for |
| --- | --- |
| Fast | Chat, generated views, judgments and summaries |
| Implement | Coding |
| Hard | Plans and reviews |

A tier left empty uses the provider's default model or another tier's. A provider other than OpenAI or Anthropic needs at least one model named.

Choose **Save**. Each connection then has its own row. Use **Active** to turn it on or off, **Move up** and **Move down** to set which one is used first, **Test** to check it, and **Remove** to delete it. A Claude subscription has no **Test**. Saved keys are never displayed in full.

Calls use your configured models and your provider's billing, outside the deployment's daily model budget. A rejected key or exhausted provider quota appears as a failure; Smithers does not silently switch to the deployment's model.

## Spend alerts

An Admin can set **Email** recipients and a **Telegram chat** under **Spend alerts**. Save each channel separately; an empty field turns that channel off. Delivery receipts show **Sent**, **Retrying** or **Refused** with the reason. Model spend appears in Admin notifications.

## Sandboxes

An Admin sets **Awake**, **Awake per person** and **Monthly alert ($)** under **Sandboxes**, then chooses **Save**.

Defaults are 20 awake across the deployment, 2 per person and a $100 monthly alert. A sandbox that would exceed an awake limit waits for capacity. Setting the monthly alert to $0 turns that alert off; it does not cap spending. **Saving** or **Not saved** means the update has not landed.

Operators can also configure [deployment limits](operator.md).
