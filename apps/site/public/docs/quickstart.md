# Quickstart

> Sign in to the Hosted Sandbox Preview, try a terminal command, and check whether a GitHub repository is available.

You need a browser and a GitHub account to open a terminal on [smithers.sh](https://smithers.sh). You can start with an empty sandbox while you wait for repository access.

## Open a terminal

Under **Hosted Sandbox Preview**, choose [Open a sandbox](https://smithers.sh/app).

![Hosted Sandbox Preview on the Smithers landing page with Open a sandbox](https://smithers.sh/images/docs/welcome-home.light.webp)

Choose **Sign in with GitHub** and complete sign-in. You'll return to the sandbox.

![The terminal sandbox sign-in screen](https://smithers.sh/images/docs/quickstart-sign-in.light.webp)

In the sidebar, check **Control**. When the connection is **live**, choose **Drive** if available. Once you see **Driving**, click the terminal and run:

```sh
pwd
ls -a
```

The first command prints your working directory. The second lists its contents, including hidden files. Only one person can type at a time. Choose **Release** to let someone else drive.

## Open a repository

The preview supports public GitHub repositories under 100 files and 4 MiB. For larger projects, [run Smithers locally](https://smithers.sh/docs/local-quickstart/).

Choose [Host a repo](https://smithers.sh/host), enter `owner/repo` or a GitHub repository URL, then choose **Continue**. Smithers checks whether a hosting operator has approved that repository.

- **Request to add repo** submits a repository request. A **Requested** message with a number confirms your place in the queue. Return to the same repository address later to check access.
- **Awaiting setup** means an operator still needs to choose **Add repo**. During import, use **Refresh** to check progress.
- When the repository is ready, sign in if prompted. In the terminal, the source files are under `/s/owner/repo`. Replace `owner/repo` with your repository name.

![A repository awaiting approval with Request to add repo](https://smithers.sh/images/docs/quickstart-request.light.webp)

Only maintainers can drive the repository's main sandbox. Choose **Fork** under **Sandboxes** to work in a separate copy, then check **Control** before typing.

## Where to go next

For local workflows, see [How durable flows work](https://smithers.sh/docs/durable-flows/). If your organization runs the separate Smithers web app (`apps/mvp`), use that deployment's address for [Settings](https://smithers.sh/docs/settings/), [personal flows](https://smithers.sh/docs/flows/), and [Chat commands](https://smithers.sh/docs/commands/).
