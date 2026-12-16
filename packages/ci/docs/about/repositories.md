---
title: "Will Smithers run my CI?"
description: "Find out which workflow files Smithers reads and which jobs it can replay."
---

Start with `smithers-ci inventory` in your repository. Look for the commands
you normally run on a pull request. Then [run a replay](../getting-started/quickstart.md)
and check the report for jobs Smithers left out. A successful replay only
covers the jobs that ran.

## CI it reads

| Source         | Read from                                      |
| -------------- | ---------------------------------------------- |
| GitHub Actions | `.github/workflows/*`                          |
| Justfile       | a `Justfile`                                   |
| Makefile       | a root `Makefile`, `makefile` or `GNUmakefile` |
| `package.json` | its `scripts`                                  |
| Turborepo      | `turbo.json`                                   |

Any other CI system, such as Jenkins, CircleCI or GitLab CI, is not read.

## Languages

Smithers can replay shell commands in many languages. To decide which
checks an edit affects, it can also follow imports in TypeScript and
[trace Zig builds](../strategies/zig.md).

For example, editing a shared TypeScript module can affect tests in several
packages. If Smithers can't follow an import, it treats the check that uses
it as affected by every change.

## The repositories it is built on

| Repository              | Language   | CI driven by                          |
| ----------------------- | ---------- | ------------------------------------- |
| Smithers                | TypeScript | GitHub Actions running Smithers build |
| VibeLang                | TypeScript | Smithers build                        |
| `smithersai/needlefish` | Zig        | A Justfile; no GitHub workflows       |
| `tj/commander.js`       | JavaScript | GitHub Actions, Jest, ESLint          |
| `pallets/click`         | Python     | GitHub Actions, pytest, tox           |

## What it does not run

- **Steps with no command.** A hosted service container, or a third-party
  GitHub Action that runs no shell command, is listed in the inventory as
  unsupported, with the reason. A checkout, a setup action, a cache, a local
  composite action and a local workflow a job calls are read: see
  [GitHub Actions workflows](../concepts/github-actions.md).
- **What only GitHub knows.** A job that reads a secret, a pull request's
  title, or what another job gave is left out, and the report says which.
- **Jobs for a self-hosted runner.** That machine has things this one does not,
  so the replay leaves the job out and says why. `smithers-ci apply` keeps the
  job on the labels it names in `runs-on`.
- **Jobs for another operating system.** A job, or a matrix variant, that runs
  on another system than your machine is listed and not run. A variant's
  runner is read with its own values, also when `runs-on` is an expression. When every job
  is for another system, the command names the system and exits with code 3.
- **Jobs that need a tool you do not have.** Smithers CI downloads no tool. A
  job that sets up a tool your machine lacks is listed with the tool to
  install. See [setup actions](../concepts/how-it-works.md#setup-actions).

When the repository depends on something Smithers CI cannot run, the command
stops with exit code 3 and names it. `smithers-ci inventory` shows what was
read and what was marked unsupported, without replaying anything: under each
job what stops it, and at the top each file that could not be read, such as a
workflow that does not parse.
