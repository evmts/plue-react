# Smithers Cloud

<pre align="center">
███████╗███╗   ███╗██╗████████╗██╗  ██╗███████╗██████╗ ███████╗
██╔════╝████╗ ████║██║╚══██╔══╝██║  ██║██╔════╝██╔══██╗██╔════╝
███████╗██╔████╔██║██║   ██║   ███████║█████╗  ██████╔╝███████╗
╚════██║██║╚██╔╝██║██║   ██║   ██╔══██║██╔══╝  ██╔══██╗╚════██║
███████║██║ ╚═╝ ██║██║   ██║   ██║  ██║███████╗██║  ██║███████║
╚══════╝╚═╝     ╚═╝╚═╝   ╚═╝   ╚═╝  ╚═╝╚══════╝╚═╝  ╚═╝╚══════╝
</pre>

<p align="center"><strong>Review a repository’s factory runs, failures and decisions.</strong></p>

<p align="center">
  <a href="docs/features/factory.md">Factory views</a> ·
  <a href="docs/features/feeds.md">Repository feeds</a> ·
  <a href="docs/infrastructure.md#local">Local setup</a> ·
  <a href="../../packages/ci/docs/cloud.md">Cloud access</a>
</p>

## Overview

The Smithers Cloud web app brings a repository’s work into one place. Open **Factory** to see which changes failed checks, read a review or find a decision waiting for you. A collector publishes repository feeds, so each view shows the state at the last update.

React reads local TanStack DB collections. Electric syncs shared records from Postgres. The browser runs the agent and calls the model through an Effect service on Cloudflare Workers.

## Quickstart

In a repository with a factory feed, open **Factory → Now**. Check the update time, then open **Failures** to see open and resolved failures. The Factory tab appears after the first feed documents arrive.

For local development, start Docker and use a checkout with workspace dependencies installed. Follow the [local setup](docs/infrastructure.md#local) to configure the model before starting the app. Use the local Compose database for migrations.

```sh
cd apps/mvp
pnpm db:up
pnpm db:migrate
pnpm dev
```

Open `https://localhost:1443/app`. A fresh local database has no repository feed.
