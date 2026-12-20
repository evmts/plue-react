# Patterns research and selection

**Living research brief · December 19, 2026.** [Product journey](product.md) · [Canvas states](design.md) · [Earlier comparative research](research.md)

The catalog answers two different questions. What recurring jobs have people found useful? Which one is worth trying for this person, right now? Maintain broad coverage before a visitor arrives. At connection time, let the visitor's agent narrow the choices using context it already has permission to use.

## Count goals, methods and sources separately

Group by category, then by the result the person wants. Within a workflow, retain variants when inputs, connectors, approvals or the method meaningfully change. Group repeated descriptions of the same method under that variant. Retain each original source and any evidence of actual use. Routing a support ticket and drafting an answer have different outcomes. Routing by queue and routing by account owner are variants of the same goal.

Rank the family once. Estimate likely reach across roles, value per use and frequency separately. Give repeated use by independent operators a large boost. Count an organization once per goal even when a case study, fork and template all describe it. Label unverified leads, estimates and verified examples separately. Keep editorial priority separate from adoption. An agent should still choose the best match for a particular user, including a specialist variant that ranks low overall.

For connector planning, count distinct families that mention a service and inspect the proposed read or write. A mention alone does not establish customer demand. A sample response must never imply that an external action took place.

## Start with evidence, then look for gaps

The December walkthrough found 208 cards, of which 95 were use cases. Of 21 installed browser examples, only one was a use case, a greeting. These numbers describe the editor at the time of review, not the coverage of Smithers Cloud. In a deliberately challenging sample, all 16 titles found the intended card but only five of 16 task phrases did. For example, searching for “weekly digest” missed Friday update bot. Preserve the titles and add the language people use for the job.

Study popular directories and specialist collections. Follow a template back to a creator and look for a team actually using it. Include manual practices that could benefit from automation and explicitly mark which parts still require judgment. Do not claim exhaustive coverage. Maintain a gap list by field, user role, input, trigger, output, required access and strength of evidence.

### Seed evidence for repeatable jobs

| Pattern family | Independent examples and limits | First useful try |
| --- | --- | --- |
| Route an incoming request | [Wayfair](https://www.aboutwayfair.com/careers/tech-blog/automating-supplier-ticket-management-with-llm-agents-lessons-from-the-field) describes supplier tickets. [Intercom](https://www.intercom.com/blog/custom-bots-for-support/) describes collecting details before routing. [Linear](https://linear.app/now/cx-in-linear) illustrates human ownership. | Present a redacted ticket and show the owner, reason and missing fields before assigning it. |
| Turn meetings into owned work | [General Intelligence Company](https://www.generalintelligencecompany.com/writing/a-day-in-the-life-of-the-world-s-most-ai-forward-company) describes standup follow-up. [GitLab](https://handbook.gitlab.com/handbook/company/culture/all-remote/meetings/) documents the manual habit. These support the same need with different levels of automation. | Extract actions with quotes. Resolve missing owners. Let a person choose which tickets to create. |
| Check background changes | [Stripe](https://stripe.dev/blog/minions-stripes-one-shot-end-to-end-coding-agents) and [Spotify](https://engineering.atspotify.com/2025/12/feedback-loops-background-coding-agents-part-3) describe agent work with verification. | Show the proposed change, the checks it needs and evidence for the next human decision. |
| Migrate many callers | [Slack](https://slack.engineering/balancing-old-tricks-with-new-feats-ai-powered-conversion-from-enzyme-to-react-testing-library-at-slack/) and [Spotify](https://engineering.atspotify.com/2026/06/code-with-claude-coding-is-no-longer-the-constraint) describe migrations at scale. | Demonstrate one representative conversion and compare results before expanding scope. |
| Prepare internal work from business systems | [TUP](https://n8n.io/case-studies/tup/), [ClickUp](https://zapier.com/customer-stories/clickup/) and [Stellantis](https://www.make.com/success-stories/stellantis-make-ai-customer-support-automation/) are vendor-published accounts of different jobs. Keep them separate. | Demonstrate the appropriate calendar update, ticket brief or proposed response without writing to the destination. |
| Inspect a visual artifact | [Three.js skills](https://github.com/CloudAI-X/threejs-skills), [Impeccable](https://github.com/pbakaus/impeccable) and [Remotion skills](https://github.com/remotion-dev/skills) are specialist sources. Publication alone does not establish adoption. | Given the matching input, offer a scene loading comparison, a CSS layout check or a caption preview. |

### Source priorities

- **Highest creator priority across the collection** goes to Poteto's [P-Stack](https://github.com/cursor/plugins/tree/main/pstack). Index the playbooks, skills, agents and automations. Distinguish reusable principles from end-to-end workflows. Preserve the original source when a mirror republishes it.
- **Very high field evidence** goes to workflows demonstrably used in a business or serious project. Promote a recurring pattern further when independent users or organizations describe it. A second genuine use in the same team supports recurrence, while use in another organization also supports breadth. Count both explicitly.
- Give additional editorial weight to Will Cory's directly attributed workflows, [Smithers' own examples](../../.smithers/flows), [Dex Horthy](https://www.humanlayer.dev/blog/advanced-context-engineering), [Vaibhav Gupta and Horthy](https://boundaryml.com/podcast/2025-10-14-no-vibes-allowed), [Jarred Sumner](https://bun.com/blog/bun-in-rust), [Andrej Karpathy](https://github.com/karpathy/autoresearch), [Mario Zechner](https://mariozechner.at/posts/2025-11-30-pi-coding-agent/), [Effect contributors](https://github.com/Effect-TS/language-service/blob/main/CLAUDE.md) and [Shaw Walters' public account](https://www.youtube.com/watch?v=MzNzu7S7ct8). Distinguish personal practice from team conventions and third-party attribution.
- Include [G-Stack](https://github.com/garrytan/gstack) at ordinary priority. Sample [skills.sh](https://skills.sh/), [GitHub Agentic Workflows](https://github.github.com/gh-aw/gallery/), [n8n](https://n8n.io/workflows/), [Make](https://www.make.com/templates) and [Zapier](https://zapier.com/templates/ai-workflows). Treat installs, rankings, forks and stars as discovery clues. They cannot prove repeat use.

### Organize for people and agents

Expose a compact category list first, then use cases and specialist branches, then full patterns on request. Every example should be reachable, including rare ones. Give a job one primary home, cross-list related categories and keep alternate names. Preserve a separate building-block view for authors adding steps to the open canvas.

| Category | Example specialist branches and signals |
| --- | --- |
| Build and maintain software | Code review, CI, flaky tests, release preparation, migrations, incident diagnosis. A failed check or repeated checklist is a useful starting point. |
| Design and build interfaces | CSS, typography, responsive layout, accessibility, mobile and desktop UI. Look for design files, components or visual feedback. |
| Create visual and interactive media | Three.js, shaders, Blender, animation, video, audio, games, GIS and CAD. Use the specific artifact type to narrow the branch. |
| Analyze and explain | Data quality, dashboards, research, citations, writing, teaching and localization. Match the source material and intended audience. |
| Operate a business | Support, sales, operations, finance, logistics, recruitment, calendars and meetings. Identify the owner and destination before offering an action. |
| Improve an agent | Capture a repeated procedure, compare versions, test a rule, delegate or ask for a second opinion. Prefer an example where behavior is observable. |

### What each record needs

Retain a stable identity, category and niche, task aliases, intended user, recurring situation, detectable signals, input, ordered steps, decisions, output, required connectors and access, possible effects, run location, sample case, counterexample, expected behavior and last verification date. Record the original author, organization, direct URL, date observed, evidence type, limitations and related Smithers pattern separately. Leave unknowns explicit. Do not turn a promising link into an advertised runnable workflow.

Group by the job, decision and outcome. Two tools that turn meeting notes into assigned tickets may be variants of one job. A workflow that only prepares a meeting brief is a different job. Preserve every supporting observation, count independent deployments once per organization and distinguish replicated use from independent publications of the same template.

### Select for this visitor

1. The agent starts with permitted context such as current work, recent requests, saved preferences or files the user has chosen. A connection alone establishes none of these. Keep raw memories and unrelated project contents out of the catalog.
2. Match the job and available input first. Prefer something repeated, costly or frustrating that can yield a recognizable result immediately. Check permissions, required environment and whether a sample is available. A relevant specialist pattern can beat a widely used generic one.
3. Within similarly relevant choices, use independent repetition, strength of real use and creator priority. Explain the recommendation in one sentence grounded in observable work. Keep alternatives accessible. With insufficient evidence, ask for a category instead of guessing.
4. After selection, show the canvas walkthrough and offer a sample or authorized live run. Record whether the user got a useful result and later reused it. Treat a correction or rejection as a reason to refine the recommendation.

### Keep researching

Begin each round by reading earlier findings and outstanding gaps. Rotate researchers and models across broad discovery, specialist searches, production corroboration and challenges to earlier claims. Preserve source notes and exclusions. Separate discovered, corroborated, tested and published states. Before publication, verify the source, test the happy path and a meaningful exception, check connector boundaries and confirm what the person actually receives. Revisit stale records as tools and permissions change.
