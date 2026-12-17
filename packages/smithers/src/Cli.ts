/**
 * Unified Incur CLI; Effect remains the durable execution and service runtime.
 * Command handlers acquire services only after parsing, keeping help/schema inert.
 * @since 1.0.0
 */

import { makeCli as makeBuildCli } from "@smthrs/build-cli/Cli"
import type { TargetApprovals as BuildTargetApprovals } from "@smthrs/build-cli/PackageExec"
import * as Positionals from "@smthrs/build-cli/Positionals"
import type { Journal } from "@smthrs/journal"
import type * as Evaluator from "@smthrs/model/Evaluator"
import { Effect, Layer, Logger } from "effect"
import { Cli, Mcp, z } from "incur"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { dirname, resolve } from "node:path"
import * as Argv from "./cli/Argv.ts"
import * as Bridge from "./cli/ControlBridge.ts"
import { createApprovalsCli, createFlowCli, createRunsCli } from "./cli/ControlCommands.ts"
import { createEnvironmentCli } from "./cli/EnvironmentCommands.ts"
import * as Generate from "./cli/Generate.ts"
import { createGenerateCli, initialize } from "./cli/Generate.ts"
import { appendHistoryCommands } from "./cli/HistoryCommands.ts"
import * as Presentation from "./cli/Presentation.ts"
import { appendRunTiming } from "./cli/RunTimingCommand.ts"
import { createStepCacheCli } from "./cli/StepCacheCommands.ts"
import { createTokenCli } from "./cli/TokenCommands.ts"
import * as CliError from "./CliError.ts"
import { registerAttach } from "./commands/AttachCommand.ts"
import type * as Globals from "./commands/Globals.ts"
import { createNodeCli } from "./commands/Node.ts"
import { registerNode } from "./commands/NodeServe.ts"
import { createRunnerCli } from "./commands/Runner.ts"
import * as Delegate from "./Delegate.ts"
import { createEvalCli } from "./evaluation/EvalCli.ts"
import * as Init from "./Init.ts"
import { catalogCommands } from "./internal/backend/Catalog.ts"
import { mount as mountBackend } from "./internal/backend/Commands.ts"
import { retainInstallDiscovery } from "./internal/backend/InstallDiscovery.ts"
import * as Failure from "./internal/Failure.ts"
import { createCredentialsCli } from "./operator/Credentials.ts"
import { createIntegrationsCli } from "./operator/Integrations.ts"
import { createMemoryCli } from "./operator/Memory.ts"
import { localRoot } from "./operator/Store.ts"
import { createTriggersCli } from "./operator/Triggers.ts"
import * as Serve from "./Serve.ts"
import * as Unsupported from "./Unsupported.ts"
import { packageVersion } from "./Version.ts"

const options = Bridge.connectionOptions

/** Defer loading durable approval control-plane storage until a target declares `approval: "required"`. */
const lazyTargetApprovals: BuildTargetApprovals = {
  granted: async (request) => (await import("./cli/TargetApprovals.ts")).store.granted(request)
}

/** Decisions use the same Jev judge (Luna backup) as native flow completions. */
const evaluator = async (
  environment: Record<string, string | undefined>
): Promise<Layer.Layer<Evaluator.Evaluator>> => {
  const NodeControl = await import("./NodeControl.ts")
  return NodeControl.layerSeatEvaluator(environment).pipe(
    Layer.provide(NodeControl.layerRebuildableRequestExecutor(NodeControl.environmentDispatcher(environment)))
  )
}

/**
 * The environment variable that marks an invocation as made for an agent, never a person. `smthrs --mcp` and
 * `smthrs --http` set it to `agent` for their own process, so every command they run, and every `smthrs` a tool they
 * serve spawns, acts as a delegate. No value turns a delegate back into a person.
 *
 * @category constants
 * @since 1.0.0
 */
export const DELEGATE_ACT = Delegate.DELEGATE_ACT

/**
 * The commands only a person may run: the catalog operations no agent may ever invoke, and the local commands that
 * decide an approval or change a credential. A delegate invocation of any of them is refused with `person_only`
 * before its handler runs.
 *
 * @category constants
 * @since 1.0.0
 */
export const personOnlyCommands: ReadonlyArray<string> = [
  ...catalogCommands.filter((row) => row.agent === "never").map((row) => row.cli!.join(" ")),
  "approvals approve",
  "approvals deny",
  "approvals grant",
  "approvals grant-trigger",
  "approvals revoke-trigger",
  "credentials add",
  "credentials rotate",
  "credentials revoke",
  "token mint",
  // Account SSH keys are credentials: adding one grants repository and workspace access as the person.
  "ssh-key add",
  "ssh-key delete"
]

/**
 * Construct the public command tree without opening stores or evaluating declarations.
 * @category constructors
 * @since 1.0.0
 */
export const makeCli = (
  config: Bridge.Runtime = {},
  documentation: { humanHelp?: boolean } = {}
): ReturnType<typeof makeBuildCli> => {
  // The host's environment, or the process's when the host supplies none.
  const environment = config.environment ?? process.env
  /** The shared guard's inputs. */
  const globalsOf = (): Globals.Options => ({ environment })
  // Decision 0017 §9: agents never act as the person. A served transport marks this process a delegate, in the
  // environment its children inherit as well as here, and the mark outlives the call that set it.
  let served = false
  const delegate = (): void => {
    served = true
    Reflect.set(environment, DELEGATE_ACT, "agent")
  }
  /**
   * Refuses a person-only command to a delegate: this process once it serves `--mcp` or `--http`, any process the
   * environment marks, and every call that arrives as an HTTP request. An MCP tool's name joins its path with `_`.
   */
  const personOnly = (
    context: {
      readonly command: string
      readonly request?: Request | undefined
      readonly error: (options: {
        readonly code: string
        readonly message: string
        readonly exitCode: number
      }) => never
    },
    next: () => Promise<void>
  ): Promise<void> => {
    const delegated = served || Delegate.principalOf(environment) === "agent" || context.request !== undefined
    const command = personOnlyCommands.find((path) =>
      path === context.command || path.replaceAll(" ", "_") === context.command
    )
    return delegated && command !== undefined
      ? context.error({
        code: "person_only",
        message: `smthrs ${command} needs a person. An agent can propose it; a person runs it from their own terminal.`,
        exitCode: 1
      })
      : next()
  }
  const mcpGlobals = z.object({
    audience: z.enum(["auto", "human", "agent"]).default("auto"),
    silent: z.boolean().default(false),
    ui: z.enum(["auto", "tty", "stream", "plain"]).default("auto")
  })
  const makeMcp = <Name extends string>(name: Name) => {
    const mcp = Cli.create(name, {
      version: packageVersion,
      description: "Register the Smithers MCP server with an agent",
      globals: mcpGlobals
    }).command("add", {
      description: "Register with Claude Code or Codex; omit --agent to configure both",
      mcp: false,
      options: options.extend({
        agent: z.string().optional(),
        memoryDb: z.string().min(1).optional().describe(
          "SQLite file the registered agents share as their memory store (defaults to SMITHERS_MEMORY_DB)"
        ),
        verbose: z.boolean().default(false).describe("Show redacted diagnostic details")
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const Agents = await import("./Agents.ts")
          const requested = c.options.agent
          const targets = requested === undefined
            ? Agents.agents
            : Agents.agents.filter((agent) => agent.id === requested)
          if (targets.length === 0) {
            throw new CliError.UsageError({
              message: `Unknown agent ${requested}. Known agents: ${Agents.agents.map((agent) => agent.id).join(", ")}`
            })
          }
          // The store the entry records travels with the environment the agent's profile is read from.
          const registering = c.options.memoryDb === undefined
            ? environment
            : { ...environment, SMITHERS_MEMORY_DB: c.options.memoryDb }
          const wired = targets.map((agent) => Agents.addMcp(agent, environment["HOME"], registering))
          if (wired.every((entry) => entry.status === "failed")) {
            const stderr = config.stderr ?? process.stderr
            stderr.write(`${Agents.manualInstructions(targets.map((agent) => agent.id), registering)}\n`)
            throw new CliError.UnsupportedError({ message: "Could not register the MCP server" })
          }
          return wired
        })
    }).command("login", {
      description: "Sign in to a remote Smithers MCP server via OAuth 2.1 + PKCE",
      mcp: false,
      options: options.extend({
        origin: z.string().default("https://smithers.sh").describe("Smithers origin URL (default https://smithers.sh)"),
        repo: z.string().optional().describe("Optional repository scope (owner/name, e.g. evmts/voltaire)"),
        scope: z.string().default("mcp:read mcp:write").describe("OAuth scopes to request"),
        noOpen: z.boolean().default(false).describe("Print the authorize URL instead of opening a browser")
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const McpRemote = await import("./cli/McpRemote.ts")
          return McpRemote.loginMcpRemote({
            origin: c.options.origin,
            repo: c.options.repo,
            scope: c.options.scope,
            noOpen: c.options.noOpen,
            env: environment,
            stderr: config.stderr ?? process.stderr
          })
        })
    }).command("serve", {
      description: "Bridge stdio MCP clients to a remote Smithers Streamable HTTP MCP endpoint",
      mcp: false,
      options: options.extend({
        origin: z.string().default("https://smithers.sh").describe("Smithers origin URL (default https://smithers.sh)"),
        repo: z.string().optional().describe("Optional repository endpoint (owner/name, e.g. evmts/voltaire)")
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const McpRemote = await import("./cli/McpRemote.ts")
          await McpRemote.serveMcpStdioBridge({
            origin: c.options.origin,
            repo: c.options.repo,
            env: environment,
            stderr: config.stderr ?? process.stderr
          })
          return { status: "closed" as const }
        })
    })
    Positionals.guard(mcp, mcpGlobals)
    mcp.use(personOnly)
    mcp.use((context, next) => Presentation.scope(context, config, next))
    return mcp
  }
  const mcp = makeMcp("mcp")
  /**
   * Runs one `alerts` operation over the project's durable journal, the one
   * the local control plane writes, and refuses a remote invocation first.
   */
  const overJournal = async <A, E>(
    connection: Bridge.ConnectionOptions,
    operation: Effect.Effect<A, E, Journal.Journal>
  ): Promise<A> => {
    localRoot(connection, environment)
    const resolved = Bridge.configuration(connection, config)
    const NodeControl = await import("./NodeControl.ts")
    return Bridge.project(
      operation.pipe(Effect.provide(NodeControl.engineDurable(resolved.root, undefined, resolved).journal)),
      connection,
      config
    )
  }
  const alertRun = z.string().min(1).describe("The run that owns the problem; any id, not only a started run")
  const alertsList = (data: Readonly<Record<string, unknown>>): Array<Presentation.Next> => [{
    command: `alerts list --run ${Presentation.quote(String(data["runId"]))}`,
    description: "List the run's open alerts"
  }]
  const alerts = Cli.create("alerts", {
    description: "Report a probe, page a person once, and acknowledge the alert"
  })
    .command("report", {
      description: "Record a probe result in a run and page about an alert that has waited long enough",
      mcp: { annotations: { readOnlyHint: false } },
      options: options.extend({
        run: alertRun,
        probe: z.string().min(1).describe("The probe's name, which is the alert's condition"),
        state: z.enum(["failing", "ok"]).describe("What the probe saw"),
        summary: z.string().optional().describe("One line a person reads in the page")
      }),
      run: async (c) => {
        const AlertsCmd = await import("./commands/Alerts.ts")
        return Presentation.guard(
          c,
          () =>
            overJournal(
              c.options,
              AlertsCmd.report({
                runId: c.options.run,
                probe: c.options.probe,
                state: c.options.state,
                summary: c.options.summary
              }, globalsOf())
            ),
          { next: alertsList, render: (outcome) => ({ human: AlertsCmd.renderReport(outcome) }) }
        )
      }
    })
    .command("list", {
      description: "List a run's open alerts, whether each was delivered, and who acknowledged it",
      mcp: { annotations: { readOnlyHint: true } },
      options: options.extend({ run: alertRun }),
      run: async (c) => {
        const AlertsCmd = await import("./commands/Alerts.ts")
        return Presentation.guard(
          c,
          () => overJournal(c.options, AlertsCmd.list(c.options.run, globalsOf())),
          { next: [], render: (listing) => ({ human: AlertsCmd.renderList(listing) }) }
        )
      }
    })
    .command("ack", {
      description: "Take an open alert so it is neither paged nor repeated again",
      mcp: { annotations: { readOnlyHint: false } },
      options: options.extend({
        run: alertRun,
        id: z.string().min(1).describe("The alert's id, the Alert: line of its page"),
        by: z.string().min(1).optional().describe("Who takes it; defaults to the operating system user name")
      }),
      run: async (c) => {
        const AlertsCmd = await import("./commands/Alerts.ts")
        return Presentation.guard(
          c,
          () =>
            overJournal(
              c.options,
              AlertsCmd.acknowledge({ runId: c.options.run, alertId: c.options.id, by: c.options.by }, globalsOf())
            ),
          { next: alertsList, render: (taken) => ({ human: `${taken.by} acknowledged ${taken.alertId}.` }) }
        )
      }
    })
  const cli = makeBuildCli({
    ...config,
    cliName: "smthrs",
    cliVersion: packageVersion,
    cliDescription: "Build workspace targets and operate durable agent flows",
    sync: {
      cwd: dirname(createRequire(import.meta.url).resolve("@smthrs/cli/package.json")),
      include: ["skills/*"]
    },
    cacheSteps: createStepCacheCli(config),
    approvals: config.approvals ?? lazyTargetApprovals
  })
  cli.use(personOnly)
  cli.use((context, next) => Presentation.scope(context, config, next))
  cli
    .command(createFlowCli(config))
    .command(appendHistoryCommands(appendRunTiming(createRunsCli(config), config), config))
    .command(createApprovalsCli(config))
    .command(createGenerateCli(config))
    .command(createMemoryCli())
    .command(mcp)
    .command(createCredentialsCli())
    .command(createTokenCli(config))
    .command(createRunnerCli(config))
    .command(createNodeCli())
    .command(registerAttach({ ...config.mcpStdio, approve: config.attachApproval, signal: config.signal }))
    .command(registerNode(environment, { ...config.mcpStdio, signal: config.signal }))
    .command(alerts)
    .command(createTriggersCli(config))
    .command(createIntegrationsCli())
    .command(createEnvironmentCli(config))
    .command(createEvalCli(config))
    .command("init", {
      description: "Initialize workspace and target declarations plus a starter flow, preserving existing files",
      mcp: { annotations: { readOnlyHint: false } },
      args: z.object({ name: z.string().optional() }),
      options: z.object({
        root: z.string().optional().describe("Directory to initialize; defaults to cwd"),
        vibe: z.boolean().default(false).describe("Create flow.vibe instead of flow.ts"),
        global: z.boolean().default(false).describe("Removed; initialize a workspace instead")
      }),
      run: (c) =>
        Presentation.guard(c, () => {
          if (c.options.global) throw Unsupported.flagError(Unsupported.findFlag("init", "global"))
          const root = resolve(c.options.root ?? process.cwd())
          return initialize(root, c.args.name ?? Init.defaultName(root), environment, { vibe: c.options.vibe })
        }, { next: Generate.scaffolded })
    })
    .command("doctor", {
      description: "Check project discovery, providers, tools, and durable-state compatibility",
      mcp: { annotations: { readOnlyHint: true } },
      options,
      run: (c) =>
        Presentation.guard(c, async () => {
          const [DoctorCmd, Doctor] = await Promise.all([import("./commands/Doctor.ts"), import("./Doctor.ts")])
          const globals = globalsOf()
          // Local diagnostics read the discovery snapshot without opening
          // execution databases; a remote host answers with its own catalog.
          const report = !Bridge.isRemote(c.options, config)
            ? await Bridge.project(DoctorCmd.fromRegistry(globals), c.options, config)
            : await Bridge.query(DoctorCmd.fromControl(globals), c.options, config)
          // The complete report stays available to scripts on a nonzero exit.
          if (Doctor.failed(report)) config.exit?.(1)
          return report
        }, { next: [{ command: "info", description: "Inspect workspace and host configuration" }] })
    })
    .command("serve", {
      aliases: ["gateway"],
      description: "Host the control gateway and durable trigger scheduler",
      mcp: false,
      options: options.extend({
        host: z.string().default(Serve.defaultBind.host),
        port: z.number().int().min(0).max(65535).default(Serve.defaultBind.port),
        listen: z.boolean().default(false),
        operatorTokenFile: z.string().min(1).optional().describe(
          "Write the session credential to a private file instead of stderr"
        )
      }),
      run: (c) =>
        Presentation.guard(
          c,
          () =>
            Bridge.host(
              {
                host: c.options.host,
                port: c.options.port,
                listen: c.options.listen,
                operatorTokenFile: c.options.operatorTokenFile,
                credential: environment["SMITHERS_TOKEN"]
              },
              c.options,
              config
            )
        )
    })
    .command("gc", {
      description: "Collect old terminal runs and compact their journals; separate from target caches",
      mcp: false,
      destructive: true,
      options: options.extend({
        yes: z.boolean().default(false),
        olderThan: z.string().default("30d"),
        dryRun: z.boolean().default(false)
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          localRoot(c.options)
          const GcCmd = await import("./commands/Gc.ts")
          const swept = await Bridge.local(
            GcCmd.sweep({ olderThan: c.options.olderThan, dryRun: c.options.dryRun, yes: c.options.yes }, globalsOf()),
            c.options,
            config
          )
          // A partial sweep still reports what the readable databases held.
          if (swept.failures.length > 0) config.exit?.(1)
          return swept
        })
    })
    .command("suggest", {
      description: "Discover ways Smithers can help; interactively choose one to implement",
      mcp: { annotations: { readOnlyHint: false } },
      args: z.object({ path: z.string().optional() }),
      options: z.object({ root: z.string().optional(), seat: z.string().optional(), list: z.boolean().default(false) }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const [Suggest, Ui, RedactedLogger] = await Promise.all([
            import("./Suggest.ts"),
            import("./Ui.ts"),
            import("@smthrs/journal/RedactedLogger")
          ])
          const root = c.args.path === undefined ? localRoot(c.options) : resolve(c.args.path)
          if (!Suggest.isDirectory(root)) {
            throw new CliError.UsageError({ message: `The path must be a directory: ${root}` })
          }
          const documents: Array<unknown> = []
          const presentation = Presentation.current()!.policy
          const json = presentation.structured
          const outcome = await Bridge.run(
            Suggest.run({
              root,
              seat: c.options.seat,
              list: c.options.list,
              json,
              environment,
              emit: (line) => {
                documents.push(JSON.parse(line))
              }
            }).pipe(
              Effect.provideService(
                Ui.Ui,
                Ui.make({
                  output: Presentation.current()!.stderr,
                  input: process.stdin,
                  interactive: presentation.interactive
                })
              ),
              Effect.provide(RedactedLogger.layer()),
              Effect.provideService(Logger.LogToStderr, true)
            ),
            config
          )
          config.exit?.(Suggest.exitStatus(outcome))
          return json ? { ...outcome, documents } : undefined
        })
    })
    .command("open", {
      description: "Open this checkout's repository in the Smithers app; `smthrs .` is the same",
      mcp: false,
      args: z.object({ directory: z.string().optional().describe("Checkout directory; defaults to cwd") }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const OpenCmd = await import("./commands/Open.ts")
          return OpenCmd.open(OpenCmd.processHost(environment), c.args.directory)
        })
    })
    .command("tui", {
      description: "Open the terminal coding agent",
      mcp: false,
      args: z.object({ directory: z.string().optional().describe("Working directory; defaults to cwd") }),
      options: z.object({
        model: z.string().optional().describe("Chat seat as provider:model"),
        continue: z.boolean().default(false).describe("Continue the latest session in the directory"),
        resume: z.boolean().default(false).describe("Pick a session to continue"),
        print: z.string().optional().describe("Answer one prompt, print it, and exit"),
        approve: z.enum(["all", "ask", "deny"]).optional().describe("Consequential calls: all, ask, or deny"),
        budgetTokens: z.string().optional().describe(
          "Token cap per turn and worker (default 200M; 0 or none disables)"
        ),
        budgetDailyTokens: z.string().optional().describe(
          "Token cap per UTC day on this machine (default 2B; 0 or none disables)"
        ),
        box: z.string().optional().describe("Run worker tools in a Smithers Cloud workspace: owner/repo/id"),
        environment: z.string().optional().describe("Run the TUI app in a saved execution environment")
      }),
      alias: { model: "m", continue: "c", resume: "r", print: "p" },
      run: (c) =>
        Presentation.guard(c, async () => {
          const TuiCmd = await import("./commands/Tui.ts")
          config.exit?.(
            await TuiCmd.run(
              { ...c.options, directory: c.args.directory },
              environment,
              undefined,
              undefined,
              config.signal
            )
          )
          return undefined
        })
    })
    .command("migrate", {
      description: "Inventory, plan, or apply the 0.x-to-1.x source migration",
      mcp: { annotations: { readOnlyHint: false } },
      args: z.object({ path: z.string().optional() }),
      options: options.extend({
        scan: z.boolean().default(false),
        apply: z.boolean().default(false),
        seat: z.string().optional(),
        allowUnsafe: z.string().optional(),
        acknowledgeRunState: z.boolean().default(false),
        allowNoVcs: z.boolean().default(false),
        keepOldSources: z.boolean().default(false),
        unit: z.string().optional(),
        maxRepairRounds: z.number().int().nonnegative().optional(),
        reportDir: z.string().optional(),
        flowsDir: z.string().optional(),
        verifyInstall: z.string().optional(),
        verifyFormat: z.string().optional(),
        verifyTypecheck: z.array(z.string()).optional(),
        verifyTest: z.string().optional(),
        verifyRead: z.array(z.string()).optional(),
        verifyUnconfined: z.boolean().default(false)
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          localRoot(c.options)
          const [Project, MigrateCmd, MigrateCommand] = await Promise.all([
            import("./Project.ts"),
            import("./commands/Migrate.ts"),
            import("@smthrs/migrate/flow/Command")
          ])
          const outcome = await Bridge.local(
            Effect.gen(function*() {
              const migrationRoot = yield* Project.MigrationRoot
              return yield* MigrateCmd.run({
                target: c.args.path ?? migrationRoot,
                scan: c.options.scan,
                apply: c.options.apply,
                seat: c.options.seat,
                allowUnsafe: c.options.allowUnsafe,
                acknowledgeRunState: c.options.acknowledgeRunState,
                allowNoVcs: c.options.allowNoVcs,
                keepOldSources: c.options.keepOldSources,
                unit: c.options.unit,
                maxRepairRounds: c.options.maxRepairRounds,
                reportDir: c.options.reportDir,
                flowsDir: c.options.flowsDir,
                verifyInstall: c.options.verifyInstall,
                verifyFormat: c.options.verifyFormat,
                verifyTypecheck: c.options.verifyTypecheck,
                verifyTest: c.options.verifyTest,
                verifyRead: c.options.verifyRead,
                verifyUnconfined: c.options.verifyUnconfined
              }, globalsOf())
            }),
            c.options,
            config
          )
          if (outcome._tag === "Parked") {
            config.exit?.(3)
            const { _tag: _, ...document } = outcome
            return document
          }
          config.exit?.(MigrateCommand.exitCode(outcome.report))
          return MigrateCmd.document(outcome.report)
        })
    })
    .command("update", {
      description: "Check the registry for newer CLI versions; does not install them",
      mcp: { annotations: { readOnlyHint: true } },
      options,
      run: (c) =>
        Presentation.guard(c, async () => {
          const [Update, UpdateCmd] = await Promise.all([import("./Update.ts"), import("./commands/Update.ts")])
          return Update.render(await Bridge.local(UpdateCmd.check(globalsOf()), c.options, config))
        })
    })
    .command("bug", {
      description: "Submit a redacted bug report to the configured endpoint",
      mcp: false,
      args: z.object({ summary: z.array(z.string()).min(1) }),
      options: options.extend({
        run: z.string().optional(),
        yes: z.boolean().default(false).describe("Post the previewed report without an interactive confirmation"),
        dryRun: z.boolean().default(false).describe("Preview the redacted report without posting")
      }),
      run: (c) =>
        Presentation.guard(c, async () => {
          const BugCmd = await import("./commands/Bug.ts")
          return Bridge.query(
            BugCmd.submit({
              summary: c.args.summary.join(" "),
              runId: c.options.run,
              yes: c.options.yes,
              dryRun: c.options.dryRun,
              // The endpoint and the already-redacted consent document go to
              // stderr even under quiet, so the operator can inspect
              // everything a subsequent POST will send.
              preview: (line) =>
                Effect.sync(() => {
                  const stderr = Presentation.current()!.stderr
                  stderr.write(`${line}\n`)
                })
            }, globalsOf()),
            c.options,
            config
          )
        })
    })
  const verbose = (tree: NonNullable<ReturnType<typeof Cli.toCommands.get>>): void => {
    for (const [name, entry] of tree) {
      if ("_group" in entry) verbose(entry.commands)
      else if ("run" in entry && entry.options?.shape.verbose === undefined) {
        tree.set(name, {
          ...entry,
          options: (entry.options ?? z.object({})).extend({
            verbose: z.boolean().default(false).describe("Show redacted diagnostic details")
          })
        })
      }
    }
  }
  // The backend mount retains local handlers for overlapping commands. Give
  // those retained option schemas the common flag before they are captured.
  verbose(Cli.toCommands.get(cli as never)!)
  // Capture supported library paths before the compatibility backend adds its
  // old doors. Scoped help may document the libraries without advertising
  // commands for the removed backend.
  const libraryDoors: Array<string> = []
  const collectLibraryDoors = (
    commands: NonNullable<ReturnType<typeof Cli.toCommands.get>>,
    prefix: Array<string> = []
  ) => {
    for (const [name, entry] of commands) {
      const path = [...prefix, name]
      if ("_group" in entry) {
        if (entry.root !== undefined) libraryDoors.push(path.join(" "))
        collectLibraryDoors(entry.commands, path)
      } else libraryDoors.push(path.join(" "))
    }
  }
  collectLibraryDoors(Cli.toCommands.get(cli as never)!)
  mountBackend(cli, config)
  verbose(Cli.toCommands.get(cli as never)!)
  // Incur 0.5 intercepts `mcp` before looking up registered commands. Dispatch
  // the mounted subtree directly so registration uses Agents.addMcp as documented.
  // Incur has no hidden-group flag. Discovery and help CLI shells are constructed
  // lazily on first use so ordinary command invocations avoid four redundant
  // `makeBuildCli()` builds and projection walks.
  type CommandTree = NonNullable<ReturnType<typeof Cli.toCommands.get>>
  const mountProjected = (
    made: ReturnType<typeof makeBuildCli>,
    tree: CommandTree
  ): ReturnType<typeof makeBuildCli> => {
    const target = Cli.toCommands.get(made as never)!
    target.clear()
    for (const [name, entry] of tree) target.set(name, entry)
    return made
  }
  const makeDiscovery = () => {
    const made = makeBuildCli({
      ...config,
      cliName: "smthrs",
      cliVersion: packageVersion,
      cliDescription: "Build workspace targets and operate durable agent flows",
      sync: { cwd: dirname(createRequire(import.meta.url).resolve("@smthrs/cli/package.json")), include: ["skills/*"] },
      approvals: config.approvals ?? lazyTargetApprovals
    })
    made.use(personOnly)
    made.use((context, next) => Presentation.scope(context, config, next))
    return made
  }
  // Appendix B.6 is an explicit discovery allowlist. Other public library
  // commands remain callable, but do not enter root help, skills or MCP.
  const doors = [
    // CEO a-4mfsx0: the documented local coding path.
    "generate flow",
    "flow start",
    "runs resume",
    "change diff",
    "doctor",
    ...catalogCommands.filter((row) =>
      row.actors.includes("external_agent") && row.agent !== "never" &&
      (row.visibility === "core" || row.visibility === "advanced")
    ).map((row) => row.cli!.join(" ")),
    "login",
    // The paged issues list (`GET /api/repos/<owner>/<name>/issues`, apps/mvp worker/github/IssueList.ts): the
    // catalog's issue doors (`issue show`, `issue new`, `issue comment`) open one issue; this one finds it.
    "issue list",
    // Adding or deleting an account SSH key is a credential mutation a person makes; an agent only lists them.
    "ssh-key list",
    "workspace ssh",
    "ssh",
    "shell",
    "exec",
    "cp",
    "api",
    "host start",
    "host stop",
    "host status",
    "host upgrade",
    "host backup",
    "host restore"
  ]
  const project = (source: Map<string, any>, target: Map<string, any>, prefix: Array<string> = [], allowed = doors) => {
    for (const [name, entry] of source) {
      const path = [...prefix, name], key = path.join(" ")
      if (!allowed.some((door) => door === key || door.startsWith(key + " "))) continue
      if ("_group" in entry) {
        const commands = new Map()
        project(entry.commands, commands, path, allowed)
        target.set(name, { ...entry, commands, ...(allowed.includes(key) ? {} : { root: undefined }) })
      } else target.set(name, entry)
    }
  }
  const discoveryTree: CommandTree = new Map()
  project(Cli.toCommands.get(cli as never)!, discoveryTree)
  retainInstallDiscovery(cli, discoveryTree)
  // The MCP server alone also serves shared agent memory: an agent CLI registered with `mcp add` saves a fact and
  // another recalls it. Root help, skills and manifests keep the reviewed list; deleting facts, notes, threads and
  // compaction stay operator commands.
  let cachedDiscovery: ReturnType<typeof makeBuildCli> | undefined
  const getDiscovery = () => cachedDiscovery ??= mountProjected(makeDiscovery(), discoveryTree)
  let cachedMcpTree: CommandTree | undefined
  const getMcpTree = () => {
    if (cachedMcpTree === undefined) {
      cachedMcpTree = new Map()
      project(Cli.toCommands.get(cli as never)!, cachedMcpTree, [], [
        ...doors,
        "memory list",
        "memory get",
        "memory set",
        "memory recall"
      ])
    }
    return cachedMcpTree
  }
  // Appendix A person-only commands belong in human help, never skills or MCP.
  // The API playground (M-36) is the exception: it is an in-app surface, and
  // its CLI door only authorizes (#3559), so it stays invocable and out of
  // every discovery tree (#3434).
  const makeHelpCli = () =>
    makeBuildCli({
      ...config,
      cliName: "smthrs",
      cliVersion: packageVersion,
      cliDescription: "Build workspace targets and operate durable agent flows",
      approvals: config.approvals ?? lazyTargetApprovals
    })
  const humanDoors = () => [
    "attach",
    "node serve",
    ...doors,
    ...catalogCommands.filter((row) =>
      row.actors.includes("person") && row.name !== "debug-api" &&
      (row.visibility === "core" || row.visibility === "advanced")
    ).map((row) => row.cli!.join(" "))
  ]
  let cachedHumanDiscovery: ReturnType<typeof makeBuildCli> | undefined
  const getHumanDiscovery = () => {
    if (cachedHumanDiscovery === undefined) {
      const humanTree: CommandTree = new Map()
      project(Cli.toCommands.get(cli as never)!, humanTree, [], humanDoors())
      cachedHumanDiscovery = mountProjected(makeHelpCli(), humanTree)
    }
    return cachedHumanDiscovery
  }
  // Only explicitly scoped help uses this projection. Root help, manifests,
  // skills and MCP continue to consume their reviewed discovery trees.
  let cachedCommandHelpTree: CommandTree | undefined
  const getCommandHelpTree = () => {
    if (cachedCommandHelpTree === undefined) {
      cachedCommandHelpTree = new Map()
      project(
        Cli.toCommands.get(cli as never)!,
        cachedCommandHelpTree,
        [],
        [...libraryDoors, ...(documentation.humanHelp ? humanDoors() : doors)]
      )
    }
    return cachedCommandHelpTree
  }
  let cachedCommandHelp: ReturnType<typeof makeBuildCli> | undefined
  const getCommandHelp = () => cachedCommandHelp ??= mountProjected(makeHelpCli(), getCommandHelpTree())
  let cachedDelegateHelpTree: CommandTree | undefined
  const getDelegateHelpTree = () => {
    if (cachedDelegateHelpTree === undefined) {
      cachedDelegateHelpTree = new Map()
      project(
        Cli.toCommands.get(cli as never)!,
        cachedDelegateHelpTree,
        [],
        [...libraryDoors, ...doors].filter((door) =>
          !personOnlyCommands.some((path) => door === path || door.startsWith(path + " "))
        )
      )
    }
    return cachedDelegateHelpTree
  }
  let cachedDelegateHelp: ReturnType<typeof makeBuildCli> | undefined
  const getDelegateHelp = () => cachedDelegateHelp ??= mountProjected(makeHelpCli(), getDelegateHelpTree())

  const invoke = cli.serve.bind(cli)
  const serve = async (
    argv: Array<string> = [],
    serveOptions?: Parameters<typeof cli.serve>[1],
    preParsed?: ReturnType<typeof Argv.parse>
  ) => {
    const parsed = preParsed ?? Argv.parse(argv, cli)
    // A served transport speaks for an agent from here on, whatever it goes on to run.
    if (parsed.mcp || argv.includes("--http")) delegate()
    // Resolve scoped help against the supported command projection, so a
    // group lists its library children as well as its install doors.
    let helpOffset = 0
    while (parsed.rest[helpOffset]?.startsWith("-")) {
      const flag = parsed.rest[helpOffset]!
      const value = parsed.options.get(flag.split("=")[0]!)
      helpOffset += !flag.includes("=") && typeof value === "string" ? 2 : 1
    }
    const helpRequested = argv.includes("--help") || argv.includes("-h")
    const delegated = served || Delegate.principalOf(environment) === "agent"
    let invocationTree = Cli.toCommands.get(cli as never)!
    let implicitGroupHelp = false
    const matchedWords: Array<string> = []
    for (const [index, word] of parsed.rest.slice(helpOffset).entries()) {
      if (word.startsWith("-")) break
      const entry = invocationTree.get(word)
      if (entry === undefined) break
      matchedWords.push(word)
      implicitGroupHelp = helpOffset + index === parsed.rest.length - 1 && "_group" in entry && entry.root === undefined
      if (!("_group" in entry)) break
      invocationTree = entry.commands
    }
    let hiddenHelp = false
    let scopedHelp = false
    if (helpRequested || (delegated && implicitGroupHelp)) {
      let visibleTree = delegated ? getDelegateHelpTree() : getCommandHelpTree()
      let reachedLast = false
      for (const [index, word] of matchedWords.entries()) {
        if (index === matchedWords.length - 1) reachedLast = true
        const visible = visibleTree.get(word)
        if (visible === undefined) {
          hiddenHelp = true
          break
        }
        scopedHelp = true
        if (!("_group" in visible)) break
        visibleTree = visible.commands
      }
      if (!reachedLast) implicitGroupHelp = false
    }
    const explicitHelp = helpRequested &&
      !parsed.mcp && !argv.includes("--http") && !argv.includes("--schema") &&
      !argv.includes("--llms") && !argv.includes("--llms-full")
    const explicitHiddenHelp = !delegated && hiddenHelp && explicitHelp
    const rootDiscovery = parsed.rest[0] === undefined || parsed.rest[0]?.startsWith("-") ||
      parsed.rest[0] === "skills" || parsed.mcp || argv.includes("--help") || argv.includes("-h") ||
      argv.includes("--llms") || argv.includes("--llms-full")
    const delegatedGroupHelp = delegated && implicitGroupHelp && !parsed.mcp && !argv.includes("--http") &&
      !argv.includes("--schema") && !argv.includes("--llms") && !argv.includes("--llms-full")
    const selectHelpDiscovery = () =>
      (explicitHelp || delegatedGroupHelp) && scopedHelp
        ? (delegated ? getDelegateHelp() : getCommandHelp())
        : !delegated && documentation.humanHelp && !parsed.mcp && parsed.rest[0] !== "skills" &&
            !argv.includes("--llms") && !argv.includes("--llms-full") &&
            (argv.includes("--help") || argv.includes("-h"))
        ? getHumanDiscovery()
        : getDiscovery()
    const dispatch = async (options: typeof serveOptions) => {
      if (
        parsed.rest[0] === "skills" && parsed.rest[1] === "add" &&
        !argv.some((word) => ["--no-global", "--help", "-h", "--schema", "--llms", "--llms-full"].includes(word))
      ) {
        const RetiredSkills = await import("./internal/RetiredSkills.ts")
        await RetiredSkills.register(homedir(), process.env.XDG_DATA_HOME || resolve(homedir(), ".local/share"))
      }
      return (rootDiscovery || delegatedGroupHelp) && !explicitHiddenHelp
        ? selectHelpDiscovery().serve(argv, options)
        : invoke(argv, options)
    }
    // Incur selects stdio before help/schema/manifests/version, but after
    // update checks and a requested update (unless help suppresses it).
    if (
      parsed.mcp && !argv.includes("--incur-update-check") &&
      (!argv.includes("--update") || argv.includes("--help") || argv.includes("-h"))
    ) {
      const McpStdio = await import("./cli/McpStdio.ts")
      const mcpTree = getMcpTree()
      // Host services only: an abort closes the input, which ends the server
      // cleanly, so the signal is not raced against it.
      await Bridge.run(
        Effect.gen(function*() {
          const stdio = yield* McpStdio.Stdio
          const input = McpStdio.input(stdio.output)
          yield* Effect.promise(() =>
            Mcp.serve("smthrs", packageVersion, mcpTree, {
              input,
              output: stdio.output,
              version: packageVersion,
              middlewares: [personOnly, (context, next) => Presentation.scope(context, config, next)]
            })
          )
          const cleanup = () => {
            stdio.input.unpipe(input)
            stdio.input.off("error", onError)
            config.signal?.removeEventListener("abort", cleanup)
            input.destroy()
          }
          const onError = (cause: Error) => input.destroy(cause)
          input.once("close", cleanup)
          stdio.input.on("error", onError)
          config.signal?.addEventListener("abort", cleanup, { once: true })
          if (config.signal?.aborted) cleanup()
          else stdio.input.pipe(input)
        }).pipe(Effect.provideService(
          McpStdio.Stdio,
          config.mcpStdio ?? {
            input: process.stdin,
            output: process.stdout
          }
        )),
        { effectContext: config.effectContext }
      )
      return
    }
    if (argv.some((word) => word === "--mcp" || word === "--http")) return dispatch(serveOptions)
    return Presentation.withErrorEnvelope(
      serveOptions?.stdout ?? ((text) => process.stdout.write(text)),
      (stdout) => dispatch({ ...serveOptions, stdout })
    )
  }
  cli.serve = async (argv = process.argv.slice(2), serveOptions) => {
    // Read the selected command's actual option arities before Incur extracts
    // built-ins. A message named --mcp is one value, never a transport switch.
    const initial = Argv.parse(argv, cli)
    argv = [...initial.incurArgv]
    const parsed = argv.length === initial.argv.length && argv.every((word, pos) => word === initial.argv[pos])
      ? initial
      : Argv.parse(argv, cli)
    if (parsed.json || parsed.format === "json" || parsed.format === "jsonl") {
      const stdout = serveOptions?.stdout ?? ((text: string) => void process.stdout.write(text))
      serveOptions = { ...serveOptions, stdout: (text) => stdout(Failure.terminalSafeJson(text)) }
    }
    let offset = 0
    // Argv retains document switches and --ui in rest; use its parsed option
    // values to skip those prefixes without mistaking their values for verbs.
    while (parsed.rest[offset]?.startsWith("-") && parsed.rest[offset] !== "--") {
      const flag = parsed.rest[offset]!
      const value = parsed.options.get(flag.split("=")[0]!)
      offset += !flag.includes("=") && typeof value === "string" ? 2 : 1
    }
    const index = parsed.restIndices[offset]
    let rewritten = false
    if (parsed.rest[offset] === "repo" && index !== undefined && argv[index + 1] === "clone") {
      // Incur does not consume a literal tail. Preserve git/jj clone options
      // as values of the existing repeatable clone-arg option.
      const tail = parsed.rest.indexOf("--")
      const separator = tail < 0 ? -1 : parsed.restIndices[tail]!
      if (separator >= 0) {
        argv = [
          ...argv.slice(0, separator),
          ...argv.slice(separator + 1).map((value) => `--clone-arg=${value}`)
        ]
        rewritten = true
      }
    }
    if (parsed.rest[offset] === "environment" && index !== undefined && argv[index + 1] === "exec") {
      const tail = parsed.rest.indexOf("--")
      const separator = tail < 0 ? -1 : parsed.restIndices[tail]!
      if (separator >= 0) {
        argv = [...argv.slice(0, separator), ...argv.slice(separator + 1).map((value) => `--arg=${value}`)]
        rewritten = true
      }
    }
    // Generic literal tails are unsupported by Incur 0.5. Keep the fence for
    // its own parser refusal, but never let tail data reach built-in extraction.
    // Supported forwarding commands above have already retained every value.
    const literalRest = parsed.rest.indexOf("--")
    const literal = literalRest < 0 ? -1 : parsed.restIndices[literalRest]!
    if (literal >= 0 && argv[literal] === "--") {
      argv = argv.slice(0, literal + 1)
      rewritten = true
    }
    if (parsed.rest[offset] === "mcp" && index !== undefined && !parsed.mcp) {
      // Incur owns the integration overview help and `mcp doctor`, which must keep
      // its `mcp` token. Doctor checks the tree that `--mcp` serves.
      if (parsed.rest[offset + 1] === "doctor") {
        const served = mountProjected(makeDiscovery(), getMcpTree())
        return served.serve(argv, serveOptions)
      }
      if (
        (parsed.rest[offset + 1] === undefined || parsed.rest[offset + 1]?.startsWith("-")) &&
        (argv.includes("--help") || argv.includes("-h"))
      ) {
        return invoke(argv, serveOptions)
      }
      return makeMcp("smthrs mcp").serve([...argv.slice(0, index), ...argv.slice(index + 1)], serveOptions)
    }
    const typed = parsed.rest[offset]
    const preParsed = rewritten ? undefined : parsed
    if (typed === undefined) return serve(argv, serveOptions, preParsed)
    // The parser decides what a verb is, and it has already refused by the
    // time its sentence is written: asking Jev beforehand would question every
    // command that runs, and the bare-label form means a token this module
    // does not recognise can still be a target. Human prose can append a
    // suggestion after refusal; structured output must remain one document.
    const write = serveOptions?.stdout ?? ((text: string) => void process.stdout.write(text))
    let refused = false
    await serve(argv, {
      ...serveOptions,
      stdout: (text) => {
        refused ||= text.includes(`'${typed}' is not a command`)
        write(text)
      }
    }, preParsed)
    if (!refused || parsed.json || parsed.format !== undefined || config.presentation?.structured) return
    const [DidYouMean, evaluatorLayer] = await Promise.all([import("./DidYouMean.ts"), evaluator(environment)])
    const suggestion = await Bridge.run(
      DidYouMean.didYouMean(
        typed,
        [],
        DidYouMean.commands(
          documentation.humanHelp && !served && Delegate.principalOf(environment) === "person"
            ? getHumanDiscovery()
            : getDiscovery()
        )
      ).pipe(
        Effect.provide(evaluatorLayer)
      ),
      config
    )
    if (suggestion !== undefined) write(`${suggestion}\n`)
  }
  return cli
}
