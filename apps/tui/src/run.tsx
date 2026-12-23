import * as Failures from "./failures.ts"
import * as Log from "./log.ts"
/**
 * smithers-tui [directory] [--model provider:id] [-c | -r] [-p "prompt"] [--approve ask|all|deny] [--budget-tokens n]
 *
 *   --approve        ask: y/n per consequential call; deny: refuse them; all (default): run them
 *   --budget-tokens  stop a turn or worker at this many tokens (default 200M; 0 or none disables)
 *   --budget-daily-tokens  stop new model calls at this many tokens per UTC day (default 2B)
 *   -c, --continue   continue the latest session in this directory
 *   -r, --resume     pick a session to continue
 *   -p, --print      run one prompt and print the answer
 *   --box            run worker tools in a Smithers Cloud workspace, owner/repo/id (or SMITHERS_BOX)
 */
import * as ScriptedJudge from "@smthrs/agent/ScriptedJudge"
import * as Seat from "@smthrs/agent/Seat"
import * as SeatResolver from "@smthrs/agent/SeatResolver"
import { spawnSync } from "node:child_process"
import { resolve } from "node:path"
import * as Approvals from "./approvals.ts"
import * as Box from "./box.ts"
import * as Budget from "./budget.ts"
import * as Cli from "./cli.ts"
import * as Debug from "./debug.ts"
import { tuiRuntime } from "./effect-boundary.ts"
import * as FlowControl from "./flow-control.ts"
import * as Host from "./host.ts"
import * as Models from "./models.ts"
import * as Print from "./print.ts"
import * as Session from "./session.ts"
import * as Spend from "./spend.ts"

/** Start the agent only after the entry point has accepted a workspace and options. */
export const run = async (parsed: Extract<ReturnType<typeof Cli.parse>, { cwd: string }>): Promise<void> => {
  const { values, cwd } = parsed
  const box = values.box ?? (process.env.SMITHERS_BOX || undefined)
  if (box !== undefined && !Cli.validBox(box)) {
    console.error("SMITHERS_BOX needs owner/repo/workspace-id")
    process.exit(1)
  }
  const approvals = Approvals.mode(process.env, { print: values.print !== undefined, flag: values.approve })
  if (typeof approvals === "object") {
    console.error(approvals.error)
    process.exit(1)
  }
  const budget = Budget.policy(process.env, { tokens: values["budget-tokens"], daily: values["budget-daily-tokens"] })
  if (budget !== undefined && "error" in budget) {
    console.error(budget.error)
    process.exit(1)
  }
  if (values.print === undefined && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    console.error("Interactive mode requires a terminal. Use --print <prompt>.")
    process.exit(1)
  }
  // Resolved before the chdir below, so a relative recording names the caller's file.
  const replay = process.env.SMITHERS_TUI_REPLAY === undefined ? undefined : resolve(process.env.SMITHERS_TUI_REPLAY)
  try {
    process.chdir(cwd)
  } catch {
    console.error(`Cannot open directory: ${cwd}`)
    process.exit(1)
  }

  // Resolve --model first. A print replay needs neither provider logins nor an account pool lookup.
  const requestedSeat = values.model ?? (replay === undefined ? undefined : `replay:${replay}`)
  const available: Models.Available = values.print !== undefined && requestedSeat?.startsWith("replay:")
    ? { models: [], defaultSeat: requestedSeat, workerSeat: requestedSeat, environment: process.env }
    : await tuiRuntime.runPromise(Models.detect(process.env))
  const seat = requestedSeat ?? available.defaultSeat
  if (seat === undefined) {
    console.error("No model is available. Run `codex login` for the ChatGPT subscription, or set a provider API key.")
    process.exit(1)
  }
  // A replay is an offline fixture that spends no tokens, so it stays out of the machine's daily ledger.
  const spending = budget === undefined
    ? {}
    : seat.startsWith("replay:")
    ? { budget: { ...(budget.tokens === undefined ? {} : { tokens: budget.tokens }) } }
    : { budget, ledger: Spend.ledger() }
  const host = Host.make({
    cwd,
    environment: available.environment,
    available,
    approvals,
    explicitApprovals: Approvals.explicitAll(process.env, values.approve),
    // Replay is an explicit offline fixture; its claims still receive evidence checks.
    ...(seat.startsWith("replay:") ? { judge: ScriptedJudge.layerAll } : {}),
    ...(box === undefined ? {} : { box: Box.workspace(process.env, box) }),
    ...spending
  }, tuiRuntime)

  if (values.print !== undefined) {
    const outcome = await Print.run({
      host,
      prompt: values.print,
      workerSeat: replay === undefined ? available.workerSeat ?? seat : seat,
      model: values.model,
      delegable: Models.delegable(available.models),
      onNotice: (line) => console.error(line)
    })
    await host.dispose()
    if (outcome._tag === "done") {
      console.log(outcome.answer)
      process.exit(0)
    }
    console.error(outcome._tag === "failed" ? `${outcome.headline}\n${outcome.line}` : "Stopped")
    process.exit(1)
  }

  // Help and print mode never initialize the terminal's native library.
  let flows: ReturnType<typeof FlowControl.make> | undefined
  try {
    await import("./native.ts")
    const [
      { createCliRenderer },
      { createRoot },
      { App },
      { createElement },
      { applyColorMode, colorModeOf },
      TargetApprovals
    ] = await Promise.all([
      import("@opentui/core"),
      import("@opentui/react"),
      import("./app.tsx"),
      import("react"),
      import("./theme.ts"),
      import("./target-approvals.ts")
    ])
    // App warms the host after first draw; discovery alone never imports a flow module.
    flows = FlowControl.make({ cwd, environment: available.environment, approvals: host.approvals! }, tuiRuntime)
    const resumeFile = values.continue === true ? Session.latest(cwd) : undefined
    const branch = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" }).stdout?.trim()
    const renderer = await createCliRenderer({
      exitOnCtrlC: false,
      // Preserve Node's ignored SIGPIPE disposition: child-pipe errors belong
      // to their owning operation and must leave the terminal usable.
      exitSignals: ["SIGINT", "SIGTERM", "SIGQUIT", "SIGABRT", "SIGHUP", "SIGBREAK", "SIGBUS"],
      targetFps: 30
    })
    applyColorMode(renderer, colorModeOf(process.env))
    Log.install()
    Debug.install()
    createRoot(renderer).render(
      createElement(App, {
        host,
        seat,
        workerSeat: replay === undefined ? available.workerSeat ?? seat : seat,
        models: available.models,
        ...(replay === undefined ? {} : { seatOf: () => seat }),
        contextWindow: (id) => SeatResolver.contextWindowTokensFor(Seat.modelIdOf(id)),
        ...(resumeFile === undefined ? {} : { resume: resumeFile }),
        pickSession: values.resume === true,
        flows,
        targets: TargetApprovals.make({ cwd }, tuiRuntime),
        ...(branch === undefined || branch === "" ? {} : { branch })
      })
    )
  } catch (error) {
    await flows?.dispose()
    await host.dispose()
    console.error(Failures.line("startup", error, `Details: ${Log.path()}`))
    process.exit(1)
  }
}
