import { cloudSalesEnabled } from "../protocol/CloudAccess.ts"
import { Command, Head, Mount, Router, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Effect, Layer, Schema } from "effect"
import { HubClient } from "../client/HubClient.ts"
import { loadLocalPreferences, saveLocalPreferences, pendingChangesetRequest, settleChangesetRequest } from "../client/LocalStore.ts"
import { PairingCredential } from "../client/PairingCredential.ts"
import {
  Changeset,
  QuotaUsage,
  Sandbox,
  sandboxIsRunnable,
  recoveryMessage,
  SessionInfo,
  User,
} from "../protocol/Schemas.ts"
import { RepositorySourceStatus } from "../protocol/RepositorySource.ts"
import { hostingRepositorySlug } from "../protocol/Repository.ts"
import { ADMISSION_REASON, GATE_CLASS, renderGateHeader, renderGateLocal } from "./GateView.ts"
import { LANDING_TITLE, renderLanding } from "./LandingView.ts"
import { AppRoute, isRepositoryRoute, isRepositorySandboxRoute, repositoryRoute } from "./routes.ts"
import { TerminalMount, TerminalMountEvent } from "./TerminalMount.ts"

const PairingCopyTarget = Schema.Literals(["token", "command"])

const attempt = { routeVersion: Schema.Number, attemptId: Schema.String }
const failedAttempt = { ...attempt, message: Schema.String }
const idleRequests = {
  creatingChangeset: null, createRequest: null, mergingChangesets: [],
  mintAttempt: null, copyAttempt: null,
}

const AppModel = Schema.Struct({
  route: AppRoute,
  loading: Schema.Boolean,
  routeVersion: Schema.Number,
  hostingInputInvalid: Schema.Boolean,
  admission: Schema.Literals(["none", "checking", "approved", "unapproved", "error"]),
  source: Schema.NullOr(RepositorySourceStatus),
  sourceBusy: Schema.Boolean,
  sourceWorkspace: Schema.Boolean,
  sourceError: Schema.NullOr(Schema.String),
  requestStatus: Schema.Literals(["idle", "submitting", "submitted", "error", "account-error"]),
  requestPosition: Schema.NullOr(Schema.Number),
  authenticated: Schema.Boolean,
  authMode: Schema.Literals(["github", "dev"]),
  user: Schema.NullOr(User),
  quota: Schema.NullOr(QuotaUsage),
  sandboxes: Schema.Array(Sandbox),
  activeSandboxId: Schema.NullOr(Schema.String),
  changesets: Schema.Array(Changeset),
  youAreDriver: Schema.Boolean,
  canDrive: Schema.Boolean,
  connected: Schema.Boolean,
  terminalConnecting: Schema.Boolean,
  terminalAttachment: Schema.Number,
  sidebarOpen: Schema.Boolean,
  changesetTitle: Schema.String,
  creatingChangeset: Schema.NullOr(Schema.Struct({ attemptId: Schema.String, submittedTitle: Schema.NullOr(Schema.String) })),
  mintAttempt: Schema.NullOr(Schema.String),
  copyAttempt: Schema.NullOr(Schema.String),
  createRequest: Schema.NullOr(Schema.Struct({ userId: Schema.String, requestId: Schema.String, sandboxId: Schema.String, title: Schema.String })),
  mergingChangesets: Schema.Array(Schema.Struct({ changesetId: Schema.String, attemptId: Schema.String })),
  stopRequests: Schema.Array(Schema.String),
  // Where to connect, never the credential: `PairingCredential` holds that outside the model.
  pairing: Schema.NullOr(Schema.Struct({ mcpUrl: Schema.String, cliCommand: Schema.String })),
  pairingCopied: Schema.NullOr(PairingCopyTarget),
  driverCommandSeq: Schema.Number,
  driverCommand: Schema.NullOr(Schema.Literals(["claim_driver", "release_driver"])),
  error: Schema.NullOr(Schema.String),
})
export type AppModel = typeof AppModel.Type

export const AppMessage = UiSchema.TaggedEnum({
  ChangedRoute: { route: AppRoute },
  SelectedHostingRepository: { slug: Schema.NullOr(Schema.String) },
  SessionLoaded: { info: SessionInfo },
  AdmissionLoaded: { routeVersion: Schema.Number, approved: Schema.Boolean },
  SourceLoaded: { routeVersion: Schema.Number, status: RepositorySourceStatus },
  SourceRequested: { routeVersion: Schema.Number, status: RepositorySourceStatus },
  SourceLaunched: { routeVersion: Schema.Number, status: RepositorySourceStatus },
  SourceFailed: { routeVersion: Schema.Number, message: Schema.String },
  SourceLaunchFailed: { routeVersion: Schema.Number, message: Schema.String },
  ClickedAddSource: {},
  ClickedResumeSource: {},
  ClickedRefreshSource: {},
  AdmissionFailed: { routeVersion: Schema.Number },
  RepositoryRequested: { routeVersion: Schema.Number, position: Schema.Number },
  RepositoryRequestFailed: { routeVersion: Schema.Number, checkAccount: Schema.optionalKey(Schema.Boolean) },
  ScopedRequestFailed: { routeVersion: Schema.Number, message: Schema.String },
  ClickedRequestRepository: {},
  ClickedRetryAdmission: {},
  ClickedCheckRequestAccount: {},
  ClickedRetryWorkspace: {},
  WorkspaceLoaded: {
    routeVersion: Schema.Number,
    activeSandbox: Sandbox,
    sandboxes: Schema.Array(Sandbox),
    changesets: Schema.Array(Changeset),
    quota: QuotaUsage,
  },
  SandboxForked: {
    routeVersion: Schema.Number,
    sandbox: Sandbox,
    quota: QuotaUsage,
  },
  SandboxStopped: {
    routeVersion: Schema.Number,
    sandboxId: Schema.String,
    quota: QuotaUsage,
  },
  SandboxRecoveryRequired: { routeVersion: Schema.Number, sandbox: Sandbox, quota: QuotaUsage },
  SandboxStopFailed: { routeVersion: Schema.Number, sandboxId: Schema.String, sandbox: Schema.NullOr(Sandbox), message: Schema.String },
  CreateFailed: failedAttempt,
  MergeFailed: failedAttempt,
  MintFailed: failedAttempt,
  CopyFailed: failedAttempt,
  ChangesetCreated: {
    ...attempt,
    changeset: Changeset,
  },
  ChangesetMerged: {
    ...attempt,
    changeset: Changeset,
    mainSandbox: Sandbox,
  },
  McpTokenMinted: {
    ...attempt,
    mcpUrl: Schema.String,
    cliCommand: Schema.String,
  },
  PairingCopied: {
    ...attempt,
    target: PairingCopyTarget,
  },
  RequestFailed: {
    message: Schema.String,
  },
  ClickedToggleSidebar: {},
  ClickedSelectSandbox: { sandboxId: Schema.String },
  ClickedFork: {},
  ClickedStopSandbox: { sandboxId: Schema.String },
  ChangedChangesetTitle: { value: Schema.String },
  ClickedCreateChangeset: {},
  ClickedMergeChangeset: { changesetId: Schema.String },
  ClickedRetryChangesetCapture: { changesetId: Schema.String },
  ClickedReconnect: {},
  ClickedClaimDriver: {},
  ClickedReleaseDriver: {},
  ClickedMintMcp: {},
  ClickedCopyPairing: { target: PairingCopyTarget },
  ClickedDismissError: {},
  TerminalEvent: { sandboxId: Schema.String, routeVersion: Schema.Number, attachmentId: Schema.Number, event: TerminalMountEvent },
})
export type AppMessage = typeof AppMessage.Type

export class LoadSession extends Command.Service<LoadSession>()("sh/LoadSession", {
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return () =>
        hub.session().pipe(
          Effect.match({
            onSuccess: (info) => AppMessage.SessionLoaded({ info }),
            onFailure: (err) => AppMessage.RequestFailed({ message: err.message }),
          }),
        )
    }),
  )
}

export class CheckRepositoryAdmission extends Command.Service<CheckRepositoryAdmission>()(
  "sh/CheckRepositoryAdmission", {
    args: { org: Schema.String, repo: Schema.String, routeVersion: Schema.Number },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const hub = yield* HubClient
    return ({ org, repo, routeVersion }) => hub.repositoryAdmission(org, repo).pipe(
      Effect.match({
        onSuccess: ({ approved, canAdd }) => AppMessage.AdmissionLoaded({ routeVersion, approved: approved || canAdd === true }),
        onFailure: () => AppMessage.AdmissionFailed({ routeVersion }),
      }),
    )
  }))
}

export class RequestRepository extends Command.Service<RequestRepository>()(
  "sh/RequestRepository", {
    args: { org: Schema.String, repo: Schema.String, routeVersion: Schema.Number, personId: Schema.optionalKey(Schema.String) },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const hub = yield* HubClient
    return ({ org, repo, routeVersion, personId }) => hub.requestRepository(
      `https://github.com/${org.toLowerCase()}/${repo.toLowerCase()}`, personId ?? null,
    ).pipe(Effect.match({
      onSuccess: ({ position }) => AppMessage.RepositoryRequested({ routeVersion, position }),
      onFailure: (err) => AppMessage.RepositoryRequestFailed({ routeVersion, checkAccount: err.status === 401 || err.code === "session_unavailable" }),
    }))
  }))
}

export class CheckRepositorySource extends Command.Service<CheckRepositorySource>()("sh/CheckRepositorySource", {
  args: { org: Schema.String, repo: Schema.String, routeVersion: Schema.Number }, success: AppMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const hub = yield* HubClient
    return ({ org, repo, routeVersion }) => hub.repositorySource(org, repo).pipe(Effect.match({
      onSuccess: (status) => AppMessage.SourceLoaded({ routeVersion, status }),
      onFailure: (error) => AppMessage.SourceFailed({ routeVersion, message: error.message }),
    }))
  }))
}
export class AddRepositorySource extends Command.Service<AddRepositorySource>()("sh/AddRepositorySource", {
  args: { org: Schema.String, repo: Schema.String, routeVersion: Schema.Number }, success: AppMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const hub = yield* HubClient
    return ({ org, repo, routeVersion }) => hub.addRepositorySource(org, repo).pipe(Effect.match({
      onSuccess: (status) => AppMessage.SourceRequested({ routeVersion, status }),
      onFailure: (error) => AppMessage.SourceFailed({ routeVersion, message: error.message }),
    }))
  }))
}
export class LaunchRepositorySource extends Command.Service<LaunchRepositorySource>()("sh/LaunchRepositorySource", {
  args: { org: Schema.String, repo: Schema.String, requestId: Schema.String, routeVersion: Schema.Number }, success: AppMessage,
}) {
  static readonly layer = this.toLayer(Effect.gen(function* () {
    const hub = yield* HubClient
    return ({ org, repo, requestId, routeVersion }) => hub.launchRepositorySource(org, repo, requestId).pipe(Effect.match({
      onSuccess: (status) => AppMessage.SourceLaunched({ routeVersion, status }),
      onFailure: (error) => AppMessage.SourceLaunchFailed({ routeVersion, message: error.message }),
    }))
  }))
}

export class OpenWorkspaceForRoute extends Command.Service<OpenWorkspaceForRoute>()(
  "sh/OpenWorkspaceForRoute",
  {
    args: { route: AppRoute, routeVersion: Schema.Number },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return ({ route, routeVersion }) =>
        Effect.gen(function* () {
          if (isRepositoryRoute(route)) {
            const org = route.params.org.trim().toLowerCase()
            const repo = route.params.repo.trim().toLowerCase().replace(/\.git$/, "")
            const opened = !isRepositorySandboxRoute(route)
              ? (yield* hub.openSandbox({ kind: "repo", org, repo })).sandbox
              : undefined
            const [listed, changesets] = yield* Effect.all([
              hub.listSandboxes({ org, repo }),
              hub.listChangesets(org, repo),
            ])
            const activeSandbox = isRepositorySandboxRoute(route)
              ? listed.sandboxes.find((sandbox) => sandbox.id === route.params.sandboxId)
              : opened
            if (!activeSandbox) {
              return AppMessage.ScopedRequestFailed({ routeVersion, message: "Sandbox unavailable." })
            }
            return AppMessage.WorkspaceLoaded({
              routeVersion,
              activeSandbox,
              sandboxes: [...listed.sandboxes],
              changesets: [...changesets],
              quota: listed.quota,
            })
          }

          if (route._tag === "AppSandbox") {
            const listed = yield* hub.listSandboxes({ kind: "empty" })
            const selected = listed.sandboxes.find(sandbox => sandbox.id === route.params.sandboxId)
            if (!selected) return AppMessage.ScopedRequestFailed({ routeVersion, message: "Sandbox unavailable." })
            return AppMessage.WorkspaceLoaded({ routeVersion, activeSandbox: selected, sandboxes: [...listed.sandboxes], changesets: [], quota: listed.quota })
          }
          const opened = yield* hub.openSandbox({ kind: "empty" })
          const listed = yield* hub.listSandboxes({ kind: "empty" })
          return AppMessage.WorkspaceLoaded({
            routeVersion,
            activeSandbox: opened.sandbox,
            sandboxes: [...listed.sandboxes],
            changesets: [],
            quota: listed.quota,
          })
        }).pipe(
          Effect.catch((err) => Effect.succeed(AppMessage.ScopedRequestFailed({ routeVersion, message: err.message }))),
        )
    }),
  )
}

export class ForkSandboxCmd extends Command.Service<ForkSandboxCmd>()("sh/ForkSandbox", {
  args: { sourceSandboxId: Schema.String, routeVersion: Schema.Number },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return ({ sourceSandboxId, routeVersion }) =>
        hub.forkSandbox({ sourceSandboxId }).pipe(
          Effect.match({
            onSuccess: ({ sandbox, quota }) => AppMessage.SandboxForked({ sandbox, quota, routeVersion }),
            onFailure: (err) => AppMessage.ScopedRequestFailed({ routeVersion, message: err.message }),
          }),
        )
    }),
  )
}

export class StopSandboxCmd extends Command.Service<StopSandboxCmd>()("sh/StopSandbox", {
  args: { sandboxId: Schema.String, routeVersion: Schema.Number },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return ({ sandboxId, routeVersion }) =>
        hub.stopSandbox(sandboxId).pipe(
          Effect.matchEffect({
            onSuccess: ({ sandbox, quota }) => Effect.succeed(sandbox.status === "recovery-required"
              ? AppMessage.SandboxRecoveryRequired({ sandbox, quota, routeVersion })
              : sandbox.status === "stopped" ? AppMessage.SandboxStopped({ sandboxId, quota, routeVersion })
                : AppMessage.SandboxStopFailed({ sandboxId, sandbox, routeVersion, message: "Stop is not confirmed. Retry Stop." })),
            onFailure: (err) => hub.getSandbox(sandboxId).pipe(Effect.match({
              onSuccess: (sandbox) => AppMessage.SandboxStopFailed({ routeVersion, sandboxId, sandbox, message: err.message }),
              onFailure: () => AppMessage.SandboxStopFailed({ routeVersion, sandboxId, sandbox: null, message: err.message }),
            })),
          }),
        )
    }),
  )
}

export class CreateChangesetCmd extends Command.Service<CreateChangesetCmd>()(
  "sh/CreateChangeset",
  {
    args: { sandboxId: Schema.String, title: Schema.String, requestId: Schema.String, parentChangesetId: Schema.optional(Schema.NullOr(Schema.String)), ...attempt },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return ({ sandboxId, title, requestId, parentChangesetId, routeVersion, attemptId }) =>
        hub.createChangeset({ sandboxId, title, requestId, ...(parentChangesetId !== undefined ? { parentChangesetId } : {}) }).pipe(
          Effect.match({
            onSuccess: (changeset) => AppMessage.ChangesetCreated({ changeset, routeVersion, attemptId }),
            onFailure: (err) => AppMessage.CreateFailed({ routeVersion, attemptId, message: err.message }),
          }),
        )
    }),
  )
}

export class MergeChangesetCmd extends Command.Service<MergeChangesetCmd>()(
  "sh/MergeChangeset",
  {
    args: { changesetId: Schema.String, ...attempt },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const hub = yield* HubClient
      return ({ changesetId, routeVersion, attemptId }) =>
        hub.mergeChangeset(changesetId).pipe(
          Effect.match({
            onSuccess: ({ changeset, mainSandbox }) =>
              AppMessage.ChangesetMerged({ changeset, mainSandbox, routeVersion, attemptId }),
            onFailure: (err) => AppMessage.MergeFailed({ routeVersion, attemptId, message: err.message }),
          }),
        )
    }),
  )
}

export class MintMcpTokenCmd extends Command.Service<MintMcpTokenCmd>()("sh/MintMcpToken", {
  args: { ...attempt, userId: Schema.String },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const pairing = yield* PairingCredential
      return ({ routeVersion, attemptId, userId }) =>
        pairing.mint(userId).pipe(
          Effect.match({
            onSuccess: (info) => AppMessage.McpTokenMinted({ routeVersion, attemptId, ...info }),
            onFailure: (err) => AppMessage.MintFailed({ routeVersion, attemptId, message: err.message }),
          }),
        )
    }),
  )
}

export class CopyPairingCmd extends Command.Service<CopyPairingCmd>()("sh/CopyPairing", {
  args: { ...attempt, userId: Schema.String, target: PairingCopyTarget },
  success: AppMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const pairing = yield* PairingCredential
      return ({ routeVersion, attemptId, userId, target }) =>
        pairing.copy(userId, target).pipe(
          Effect.match({
            onSuccess: () => AppMessage.PairingCopied({ routeVersion, attemptId, target }),
            onFailure: (err) => AppMessage.CopyFailed({ routeVersion, attemptId, message: err.message }),
          }),
        )
    }),
  )
}

export const AppCommandsLayer = Layer.mergeAll(
  Router.Push.layer,
  Router.Replace.layer,
  LoadSession.layer,
  CheckRepositoryAdmission.layer,
  RequestRepository.layer,
  CheckRepositorySource.layer,
  AddRepositorySource.layer,
  LaunchRepositorySource.layer,
  OpenWorkspaceForRoute.layer,
  ForkSandboxCmd.layer,
  StopSandboxCmd.layer,
  CreateChangesetCmd.layer,
  MergeChangesetCmd.layer,
  MintMcpTokenCmd.layer,
  CopyPairingCmd.layer,
).pipe(Layer.provide(PairingCredential.layer))

const isScratchRoute = (route: AppRoute) => route._tag === "App" || route._tag === "AppSandbox"

const sandboxRoute = (sandbox: Sandbox) => {
  if (!sandbox.repo) return AppRoute.AppSandbox({ params: { sandboxId: sandbox.id } })
  const { org, repo } = sandbox.repo
  return repositoryRoute(org, repo, sandbox.isMain ? undefined : sandbox.id)
}

const wsUrlForBrowser = (sandboxId: string): string => {
  const origin =
    typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:8787"
  return `${origin.replace(/^https:/, "wss:").replace(/^http:/, "ws:")}/api/sandboxes/${encodeURIComponent(sandboxId)}/ws`
}

const activeSandboxOf = (model: AppModel): Sandbox | null => {
  if (isRepositoryRoute(model.route) && model.admission !== "approved") return null
  return model.sandboxes.find((s) => s.id === model.activeSandboxId) ?? null
}

const routeLabelOf = (route: AppRoute): string =>
  AppRoute.match(route, {
    Landing: () => "Smithers",
    Host: () => "Host a repo",
    App: () => "smithers.sh",
    AppSandbox: () => "smithers.sh",
    Repo: ({ params }) => `${params.org}/${params.repo}`,
    RepoSandbox: ({ params }) => `${params.org}/${params.repo}`,
    ReservedRepo: ({ params }) => `${params.org}/${params.repo}`,
    ReservedRepoSandbox: ({ params }) => `${params.org}/${params.repo}`,
  })

export const App = Html.component({
  name: "SmithersShApp",
  props: Schema.Struct({ route: AppRoute }),
  model: AppModel,
  message: AppMessage,
}).make({
  init: ($) => {
    const cached = loadLocalPreferences()
    const step = $.set({
      route: $.props.route,
      loading: true,
      routeVersion: 0,
      hostingInputInvalid: false,
      admission: isRepositoryRoute($.props.route) ? "checking" : "none",
      source: null, sourceBusy: false, sourceWorkspace: false, sourceError: null,
      requestStatus: "idle",
      requestPosition: null,
      authenticated: false,
      authMode: "github",
      user: null,
      quota: null,
      sandboxes: [],
      activeSandboxId: null,
      changesets: [],
      youAreDriver: false,
      canDrive: false,
      connected: false, terminalConnecting: true, terminalAttachment: 0,
      sidebarOpen: cached.sidebarOpen,
      changesetTitle: "",
      ...idleRequests, stopRequests: [],
      pairing: null,
      pairingCopied: null,
      driverCommandSeq: 0,
      driverCommand: null,
      error: null,
    }).run(LoadSession.make())
    return isRepositoryRoute($.props.route)
      ? step.run(CheckRepositoryAdmission.make({ ...$.props.route.params, routeVersion: 0 })) : step
  },

  update: {
    SelectedHostingRepository: ($, { slug }) => {
      if ($.model.route._tag !== "Host") return $.model
      if (!slug) return $.evolve({ hostingInputInvalid: true })
      const [org, repo] = slug.split("/") as [string, string]
      return $.run(Router.push(AppRoute, repositoryRoute(org, repo)).pipe(Command.asNoop))
    },
    ChangedRoute: ($, { route }) => {
      const routeVersion = $.model.routeVersion + 1
      const step = $.evolve({
        route, routeVersion, error: null, hostingInputInvalid: false,
        admission: isRepositoryRoute(route) ? "checking" : "none",
        source: null, sourceBusy: false, sourceWorkspace: false, sourceError: null,
        requestStatus: "idle", requestPosition: null,
        sandboxes: [], activeSandboxId: null, changesets: [],
        connected: false, youAreDriver: false, canDrive: false, terminalConnecting: true, terminalAttachment: $.model.terminalAttachment + 1,
        pairing: null, pairingCopied: null, changesetTitle: "", driverCommand: null,
        ...idleRequests, stopRequests: [],
      })
      if (isRepositoryRoute(route)) return step.run(CheckRepositoryAdmission.make({ ...route.params, routeVersion }))
      return !$.model.loading && $.model.authenticated && isScratchRoute(route)
        ? step.run(OpenWorkspaceForRoute.make({ route, routeVersion })) : step
    },

    SessionLoaded: ($, { info }) => {
      const accountChanged = ($.model.user !== null || !$.model.loading) && $.model.user?.id !== info.user?.id
      const version = $.model.routeVersion + (accountChanged ? 1 : 0)
      const step = $.evolve({
        ...(accountChanged ? { admission: isRepositoryRoute($.model.route) ? "checking" as const : "none" as const, routeVersion: version, requestStatus: "idle" as const, requestPosition: null, source: null, sourceBusy: false, sourceWorkspace: false, sourceError: null, sandboxes: [], activeSandboxId: null, changesets: [], connected: false, youAreDriver: false, canDrive: false, driverCommand: null, ...idleRequests, changesetTitle: "", stopRequests: [], pairing: null, pairingCopied: null, terminalConnecting: true, terminalAttachment: $.model.terminalAttachment + 1 } : {}),
        loading: false,
        authenticated: info.authenticated,
        authMode: info.authMode,
        user: info.user,
        quota: info.quota,
        error: null,
      })
      const route = $.model.route
      const routeVersion = version
      if (accountChanged && isRepositoryRoute(route)) return step.run(CheckRepositoryAdmission.make({ ...route.params, routeVersion }))
      if (!accountChanged && $.model.sourceBusy) return step
      if (isRepositoryRoute(route)) return info.authenticated && $.model.admission === "approved"
        ? step.run(CheckRepositorySource.make({ ...route.params, routeVersion })) : step
      return info.authenticated && isScratchRoute(route)
        ? step.run(OpenWorkspaceForRoute.make({ route, routeVersion })) : step
    },

    AdmissionLoaded: ($, { routeVersion, approved }) => {
      if (routeVersion !== $.model.routeVersion || !isRepositoryRoute($.model.route)) return $.model
      const step = $.evolve({ admission: approved ? "approved" : "unapproved" })
      return approved && $.model.authenticated
        ? step.run(CheckRepositorySource.make({ ...$.model.route.params, routeVersion })) : step
    },
    SourceLoaded: ($, { routeVersion, status }) => {
      if (routeVersion !== $.model.routeVersion || !$.model.authenticated || !isRepositoryRoute($.model.route)) return $.model
      const opens = status.workspaceAvailable === true || status.state === "existing" || status.state === "ready"
      const step = $.evolve({ source: status, sourceBusy: false, sourceError: null, sourceWorkspace: $.model.sourceWorkspace || opens })
      return opens && !$.model.activeSandboxId ? step.run(OpenWorkspaceForRoute.make({ route: $.model.route, routeVersion })) : step
    },
    SourceRequested: ($, { routeVersion, status }) => {
      if (routeVersion !== $.model.routeVersion || !$.model.authenticated || !isRepositoryRoute($.model.route) || !$.model.sourceBusy) return $.model
      if (status.state === "ready") return $.evolve({ source: status, sourceBusy: false, sourceWorkspace: true }).run(OpenWorkspaceForRoute.make({ route: $.model.route, routeVersion }))
      if (!status.requestId || !status.canResume) return $.evolve({ source: status, sourceBusy: false, sourceError: null })
      return $.evolve({ source: status, sourceBusy: true, sourceError: null }).run(LaunchRepositorySource.make({ ...$.model.route.params, requestId: status.requestId, routeVersion }))
    },
    SourceLaunched: ($, { routeVersion, status }) => {
      if (routeVersion !== $.model.routeVersion || !$.model.authenticated || !isRepositoryRoute($.model.route)) return $.model
      const ready = status.state === "ready"
      const step = $.evolve({ source: status, sourceBusy: false, sourceError: ready ? null : "Import did not complete.", sourceWorkspace: $.model.sourceWorkspace || ready })
      return ready ? step.run(OpenWorkspaceForRoute.make({ route: $.model.route, routeVersion })) : step
    },
    SourceLaunchFailed: ($, { routeVersion, message }) => {
      if (routeVersion !== $.model.routeVersion || !isRepositoryRoute($.model.route)) return $.model
      return $.evolve({ sourceBusy: true, sourceError: message }).run(CheckRepositorySource.make({ ...$.model.route.params, routeVersion }))
    },
    SourceFailed: ($, { routeVersion, message }) => routeVersion !== $.model.routeVersion ? $.model : $.evolve({ sourceBusy: false, sourceError: message }),
    ClickedAddSource: ($) => !isRepositoryRoute($.model.route) || !$.model.authenticated || !$.model.source?.canAdd || $.model.sourceBusy ? $.model
      : $.evolve({ sourceBusy: true, sourceError: null }).run(AddRepositorySource.make({ ...$.model.route.params, routeVersion: $.model.routeVersion })),
    ClickedResumeSource: ($) => !isRepositoryRoute($.model.route) || !$.model.authenticated || !$.model.source?.canResume || !$.model.source.requestId || $.model.sourceBusy ? $.model
      : $.evolve({ sourceBusy: true, sourceError: null }).run(LaunchRepositorySource.make({ ...$.model.route.params, requestId: $.model.source.requestId, routeVersion: $.model.routeVersion })),
    ClickedRefreshSource: ($) => !isRepositoryRoute($.model.route) || !$.model.authenticated || $.model.sourceBusy ? $.model
      : $.evolve({ sourceError: null, sourceBusy: true }).run(CheckRepositorySource.make({ ...$.model.route.params, routeVersion: $.model.routeVersion })),
    AdmissionFailed: ($, { routeVersion }) => routeVersion === $.model.routeVersion
      ? $.evolve({ admission: "error" }) : $.model,
    ClickedRetryAdmission: ($) => isRepositoryRoute($.model.route) && $.model.admission === "error"
      ? $.evolve({ admission: "checking" }).run(CheckRepositoryAdmission.make({
          ...$.model.route.params, routeVersion: $.model.routeVersion,
        })) : $.model,
    ClickedCheckRequestAccount: ($) => isRepositoryRoute($.model.route) && $.model.requestStatus === "account-error"
      ? $.evolve({ loading: true, requestStatus: "idle", requestPosition: null }).run(LoadSession.make())
      : $.model,
    ClickedRequestRepository: ($) => {
      if ($.model.loading || !isRepositoryRoute($.model.route) || $.model.admission !== "unapproved" ||
          $.model.requestStatus === "submitting" || $.model.requestStatus === "submitted") return $.model
      const user = $.model.user
      if (user && !user.personId) return $.evolve({ requestStatus: "account-error" })
      return $.evolve({ requestStatus: "submitting" }).run(RequestRepository.make({
        ...$.model.route.params, routeVersion: $.model.routeVersion,
        ...(user?.personId ? { personId: user.personId } : {}),
      }))
    },
    RepositoryRequested: ($, { routeVersion, position }) => routeVersion === $.model.routeVersion
      ? $.evolve({ requestStatus: "submitted", requestPosition: position }) : $.model,
    RepositoryRequestFailed: ($, { routeVersion, checkAccount }) => routeVersion === $.model.routeVersion
      ? $.evolve({ requestStatus: checkAccount ? "account-error" : "error" }) : $.model,
    ScopedRequestFailed: ($, { routeVersion, message }) => routeVersion === $.model.routeVersion
      ? $.evolve({ loading: false, error: message }) : $.model,
    ClickedRetryWorkspace: ($) => $.model.authenticated &&
      (isScratchRoute($.model.route) || (isRepositoryRoute($.model.route) && $.model.admission === "approved" && $.model.sourceWorkspace))
      ? $.evolve({ error: null }).run(OpenWorkspaceForRoute.make({
          route: $.model.route, routeVersion: $.model.routeVersion,
        })) : $.model,

    WorkspaceLoaded: ($, { routeVersion, activeSandbox, sandboxes, changesets, quota }) => {
      if (routeVersion !== $.model.routeVersion) return $.model
      const merged = sandboxes.some((s) => s.id === activeSandbox.id)
        ? sandboxes
        : [activeSandbox, ...sandboxes]
      return $.evolve({
        loading: false,
        sandboxes: merged,
        activeSandboxId: activeSandbox.id,
        ...($.model.activeSandboxId === activeSandbox.id ? {} : { connected: false, terminalConnecting: true, terminalAttachment: $.model.terminalAttachment + 1, youAreDriver: false, canDrive: false, driverCommand: null }),
        ...(!sandboxIsRunnable(activeSandbox) ? { connected: false, terminalConnecting: false, terminalAttachment: $.model.terminalAttachment + 1, youAreDriver: false, canDrive: false, driverCommand: null } : {}),
        changesets,
        quota,
        error: null,
      })
    },

    SandboxForked: ($, { sandbox, quota, routeVersion }) => {
      if (routeVersion !== $.model.routeVersion) return $.model
      return $.evolve({ quota, error: null }).run(Router.push(AppRoute, sandboxRoute(sandbox)).pipe(Command.asNoop))
    },

    SandboxStopped: ($, { sandboxId, quota, routeVersion }) => {
      if (routeVersion !== $.model.routeVersion) return $.model
      const nextSandboxes = $.model.sandboxes.filter((s) => s.id !== sandboxId)
      const stopRequests = $.model.stopRequests.filter((id) => id !== sandboxId)
      if ($.model.activeSandboxId === sandboxId && (isRepositorySandboxRoute($.model.route) || $.model.route._tag === "AppSandbox")) {
        const fallback = nextSandboxes[0]
        const target = fallback ? sandboxRoute(fallback) : isRepositorySandboxRoute($.model.route)
          ? repositoryRoute($.model.route.params.org, $.model.route.params.repo) : AppRoute.App()
        return $.evolve({ sandboxes: nextSandboxes, stopRequests, activeSandboxId: null, quota, connected: false, youAreDriver: false, canDrive: false })
          .run(Router.replace(AppRoute, target).pipe(Command.asNoop))
      }
      const nextActive =
        $.model.activeSandboxId === sandboxId
          ? (nextSandboxes[0]?.id ?? null)
          : $.model.activeSandboxId
      return $.evolve({
        sandboxes: nextSandboxes,
        stopRequests,
        activeSandboxId: nextActive,
        ...($.model.activeSandboxId === nextActive ? {} : { connected: false, terminalConnecting: true, terminalAttachment: $.model.terminalAttachment + 1, youAreDriver: false, canDrive: false, driverCommand: null }),
        quota,
      })
    },

    SandboxRecoveryRequired: ($, { routeVersion, sandbox, quota }) => {
      if (routeVersion !== $.model.routeVersion) return $.model
      const active = $.model.activeSandboxId === sandbox.id
      return $.evolve({
        sandboxes: $.model.sandboxes.map(previous => previous.id === sandbox.id ? sandbox : previous),
        stopRequests: $.model.stopRequests.filter(id => id !== sandbox.id), quota, error: null,
        ...(active ? { connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, terminalAttachment: $.model.terminalAttachment + 1 } : {}),
      })
    },

    SandboxStopFailed: ($, { routeVersion, sandboxId, sandbox, message }) => {
      if (routeVersion !== $.model.routeVersion) return $.model
      const current = sandbox?.id === sandboxId ? sandbox : null
      const paused = $.model.activeSandboxId === sandboxId && current !== null && !sandboxIsRunnable(current)
      return $.evolve({ error: message, stopRequests: $.model.stopRequests.filter((id) => id !== sandboxId),
        ...(current ? { sandboxes: $.model.sandboxes.map((previous) => previous.id === sandboxId ? current : previous) } : {}),
        ...(paused ? { connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, terminalAttachment: $.model.terminalAttachment + 1 } : {}),
      })
    },

    CreateFailed: ($, { routeVersion, attemptId, message }) =>
      routeVersion !== $.model.routeVersion || $.model.creatingChangeset?.attemptId !== attemptId
        ? $.model : $.evolve({ creatingChangeset: null, error: message }),

    MergeFailed: ($, { routeVersion, attemptId, message }) =>
      routeVersion !== $.model.routeVersion || !$.model.mergingChangesets.some(m => m.attemptId === attemptId)
        ? $.model : $.evolve({ mergingChangesets: $.model.mergingChangesets.filter(m => m.attemptId !== attemptId), error: message }),

    MintFailed: ($, { routeVersion, attemptId, message }) =>
      routeVersion !== $.model.routeVersion || $.model.mintAttempt !== attemptId
        ? $.model : $.evolve({ mintAttempt: null, error: message }),

    CopyFailed: ($, { routeVersion, attemptId, message }) =>
      routeVersion !== $.model.routeVersion || $.model.copyAttempt !== attemptId
        ? $.model : $.evolve({ copyAttempt: null, error: message }),

    ChangesetCreated: ($, { changeset, routeVersion, attemptId }) => {
      const pending = $.model.creatingChangeset
      if (routeVersion !== $.model.routeVersion || pending?.attemptId !== attemptId) return $.model
      if (changeset.storageSnapshot) settleChangesetRequest(changeset.authorId, changeset.sandboxId, changeset.title)
      return $.evolve({
        changesets: [...$.model.changesets.filter((entry) => entry.id !== changeset.id), changeset],
        changesetTitle: $.model.changesetTitle === pending.submittedTitle ? "" : $.model.changesetTitle,
        creatingChangeset: null, createRequest: null,
      })
    },

    ChangesetMerged: ($, { changeset, mainSandbox, routeVersion, attemptId }) =>
      routeVersion !== $.model.routeVersion || !$.model.mergingChangesets.some(m => m.attemptId === attemptId && m.changesetId === changeset.id)
        ? $.model : $.evolve({
        mergingChangesets: $.model.mergingChangesets.filter(m => m.attemptId !== attemptId),
        changesets: $.model.changesets.map((c) =>
          c.id === changeset.id
            ? changeset
            : c.parentChangesetId === changeset.id && c.status === "open"
              ? { ...c, baseBranch: mainSandbox.branch }
              : c,
        ),
        sandboxes: $.model.sandboxes.map((s) => (s.id === mainSandbox.id ? mainSandbox : s)),
      }),

    McpTokenMinted: ($, { mcpUrl, cliCommand, routeVersion, attemptId }) =>
      routeVersion !== $.model.routeVersion || $.model.mintAttempt !== attemptId
        ? $.model
        : $.evolve({ mintAttempt: null, pairing: { mcpUrl, cliCommand }, pairingCopied: null }),

    PairingCopied: ($, { target, routeVersion, attemptId }) =>
      routeVersion !== $.model.routeVersion || $.model.copyAttempt !== attemptId
        ? $.model : $.evolve({ copyAttempt: null, pairingCopied: target }),

    RequestFailed: ($, { message }) => $.evolve({ loading: false, error: message }),

    ClickedToggleSidebar: ($) => {
      const sidebarOpen = !$.model.sidebarOpen
      saveLocalPreferences({ sidebarOpen })
      return $.evolve({ sidebarOpen })
    },

    ClickedSelectSandbox: ($, { sandboxId }) => {
      const selected = $.model.sandboxes.find(sandbox => sandbox.id === sandboxId)
      return selected && sandboxId !== $.model.activeSandboxId
        ? $.run(Router.push(AppRoute, sandboxRoute(selected)).pipe(Command.asNoop)) : $.model
    },

    ClickedFork: ($) => {
      const active = activeSandboxOf($.model)
      return active && sandboxIsRunnable(active) && !$.model.stopRequests.includes(active.id) ? $.run(ForkSandboxCmd.make({ sourceSandboxId: active.id, routeVersion: $.model.routeVersion })) : $.model
    },

    ClickedStopSandbox: ($, { sandboxId }) => {
      const sandbox = $.model.sandboxes.find((entry) => entry.id === sandboxId)
      if (!sandbox || sandbox.isMain || sandbox.status === "stopped" || sandbox.status === "recovery-required" || $.model.stopRequests.includes(sandboxId) || (sandbox.ownerId !== $.model.user?.id && $.model.user?.role !== "maintainer")) return $.model
      return $.evolve({ stopRequests: [...$.model.stopRequests, sandboxId], error: null }).run(StopSandboxCmd.make({ sandboxId, routeVersion: $.model.routeVersion }))
    },

    ChangedChangesetTitle: ($, { value }) => $.evolve({ changesetTitle: value }),

    ClickedCreateChangeset: ($) => {
      const active = activeSandboxOf($.model)
      if (!active || !sandboxIsRunnable(active) || active.isMain || !active.repo || !$.model.user || $.model.creatingChangeset) return $.model
      const title = $.model.changesetTitle.trim() || active.branch
      const request = pendingChangesetRequest($.model.user.id, active.id, title, $.model.createRequest)
      const attemptId = crypto.randomUUID()
      return $.evolve({ creatingChangeset: { attemptId, submittedTitle: $.model.changesetTitle }, createRequest: request, error: null })
        .run(CreateChangesetCmd.make({ ...request, attemptId, routeVersion: $.model.routeVersion }))
    },

    ClickedRetryChangesetCapture: ($, { changesetId }) => {
      const cs = $.model.changesets.find((entry) => entry.id === changesetId)
      if (!cs || cs.status !== "capturing" || cs.authorId !== $.model.user?.id || $.model.creatingChangeset) return $.model
      const request = { userId: cs.authorId, requestId: cs.id.slice(3), sandboxId: cs.sandboxId, title: cs.title, parentChangesetId: cs.requestParentChangesetId ?? null }
      const attemptId = crypto.randomUUID()
      return $.evolve({ creatingChangeset: { attemptId, submittedTitle: null }, createRequest: request, error: null })
        .run(CreateChangesetCmd.make({ ...request, attemptId, routeVersion: $.model.routeVersion }))
    },

    ClickedMergeChangeset: ($, { changesetId }) => {
      if ($.model.mergingChangesets.some(m => m.changesetId === changesetId)) return $.model
      const request = { changesetId, attemptId: crypto.randomUUID() }
      return $.evolve({ mergingChangesets: [...$.model.mergingChangesets, request], error: null })
        .run(MergeChangesetCmd.make({ ...request, routeVersion: $.model.routeVersion }))
    },

    ClickedReconnect: ($) => sandboxIsRunnable(activeSandboxOf($.model)) && !$.model.stopRequests.includes($.model.activeSandboxId!) && !$.model.connected && !$.model.terminalConnecting
      ? $.evolve({ terminalAttachment: $.model.terminalAttachment + 1, terminalConnecting: true, connected: false, youAreDriver: false, canDrive: false, driverCommand: null, error: null }) : $.model,

    ClickedClaimDriver: ($) => !$.model.connected || !$.model.canDrive || $.model.youAreDriver ? $.model :
      $.evolve({
        driverCommandSeq: $.model.driverCommandSeq + 1,
        driverCommand: "claim_driver",
      }),

    ClickedReleaseDriver: ($) => !$.model.connected || !$.model.youAreDriver ? $.model :
      $.evolve({
        driverCommandSeq: $.model.driverCommandSeq + 1,
        driverCommand: "release_driver",
      }),

    ClickedMintMcp: ($) => {
      if (!$.model.user || $.model.mintAttempt || $.model.copyAttempt) return $.model
      const attemptId = crypto.randomUUID()
      return $.evolve({ mintAttempt: attemptId, error: null })
        .run(MintMcpTokenCmd.make({ routeVersion: $.model.routeVersion, attemptId, userId: $.model.user.id }))
    },

    ClickedCopyPairing: ($, { target }) => {
      if (!$.model.user || $.model.mintAttempt || $.model.copyAttempt) return $.model
      const attemptId = crypto.randomUUID()
      return $.evolve({ copyAttempt: attemptId, pairingCopied: null, error: null })
        .run(CopyPairingCmd.make({ routeVersion: $.model.routeVersion, attemptId, userId: $.model.user.id, target }))
    },

    ClickedDismissError: ($) => $.evolve({ error: null }),

    TerminalEvent: ($, { event, sandboxId, routeVersion, attachmentId }) =>
      routeVersion !== $.model.routeVersion || sandboxId !== $.model.activeSandboxId || attachmentId !== $.model.terminalAttachment ? $.model : TerminalMountEvent.match(event, {
        Connecting: () => $.evolve({ connected: false, terminalConnecting: true, youAreDriver: false, canDrive: false, driverCommand: null, sandboxes: $.model.sandboxes.map((sandbox) => sandbox.id === sandboxId ? { ...sandbox, lease: { driver: null, viewers: [], acquiredAt: null } } : sandbox) }),
        Connected: () => $.evolve({ connected: true, terminalConnecting: false }),
        Disconnected: () => $.evolve({ connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, sandboxes: $.model.sandboxes.map((sandbox) => sandbox.id === sandboxId ? { ...sandbox, lease: { driver: null, viewers: [], acquiredAt: null } } : sandbox) }),
        SessionStopping: () => $.evolve({ connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, sandboxes: $.model.sandboxes.map((sandbox) => sandbox.id === sandboxId ? { ...sandbox, status: "stopping", lease: { driver: null, viewers: [], acquiredAt: null } } : sandbox) }),
        SessionEnded: ({ message }) => $.evolve({ connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, error: message, sandboxes: $.model.sandboxes.map((sandbox) => sandbox.id === sandboxId ? { ...sandbox, lease: { driver: null, viewers: [], acquiredAt: null } } : sandbox) }),
        SessionStopped: ({ message }) => $.evolve({ connected: false, terminalConnecting: false, youAreDriver: false, canDrive: false, driverCommand: null, error: message, sandboxes: $.model.sandboxes.map((sandbox) => sandbox.id === sandboxId ? { ...sandbox, status: "stopped", lease: { driver: null, viewers: [], acquiredAt: null } } : sandbox) }),
        LeaseUpdated: ({ lease, youAreDriver, canDrive }) =>
          $.evolve({
            youAreDriver,
            canDrive,
            sandboxes: $.model.sandboxes.map((s) =>
              s.id === $.model.activeSandboxId ? { ...s, lease } : s,
            ),
          }),
        CommitObserved: ({ sandboxId, commit }) =>
          $.evolve({
            sandboxes: $.model.sandboxes.map((s) =>
              s.id === sandboxId
                ? { ...s, headCommit: commit, commits: [...s.commits, commit] }
                : s,
            ),
          }),
        TerminalError: ({ message }) => $.evolve({ error: message }),
      }),
  },

  subscriptions: ({ model }) => [
    Router.subscription(AppRoute, model.route, (route) => AppMessage.ChangedRoute({ route })),
  ],

  head: ({ model }) => {
    if (model.route._tag === "Landing") return [Head.title(LANDING_TITLE)]
    const active = activeSandboxOf(model)
    const suffix = active ? ` · ${active.branch}` : ""
    return [Head.title(`${routeLabelOf(model.route)}${suffix}`)]
  },

  view: (h, model) => {
    if (model.route._tag === "Landing") return renderLanding(h)

    if (model.route._tag === "Host") {
      return h.main.class(GATE_CLASS).children(
        h.a.class("sh-gate-brand").attr("href", "/").attr("target", "_self").children("Smithers"),
        h.p.class("sh-gate-eyebrow").children("Hosted Sandbox Preview"),
        h.h1("Host a repo"),
        h.form.class("sh-host-form")
          .on("submit", ({ fields }) => AppMessage.SelectedHostingRepository({ slug: hostingRepositorySlug(fields.repository ?? "") ?? null }))
          .children(
            h.label.attr("for", "hosting-repo").children("GitHub repository"),
            h.input.class("sh-input").attr("id", "hosting-repo").attr("name", "repository")
              .attr("placeholder", "owner/repo or GitHub URL").attr("required", "")
              .attr("aria-invalid", model.hostingInputInvalid ? "true" : undefined)
              .attr("aria-describedby", model.hostingInputInvalid ? "hosting-error" : undefined),
            model.hostingInputInvalid
              ? h.p.attr("id", "hosting-error").attr("role", "alert").children("Enter an owner/repo name or a GitHub repository URL.")
              : null,
            h.button.class("sh-btn primary").attr("type", "submit").children("Continue"),
          ),
      )
    }

    if (isRepositoryRoute(model.route) && model.admission !== "approved") {
      return h.main.class(GATE_CLASS).children(
        ...renderGateHeader(h, routeLabelOf(model.route), ADMISSION_REASON),
        h.div.class("sh-gate-action sh-repo-admission").children(
        model.admission === "checking" ? h.p.attr("role", "status").children("Checking repository…")
          : model.admission === "error"
            ? h.div.children(
                h.p.attr("role", "alert").children("Could not check repository."),
                h.button.class("sh-btn").on("click", AppMessage.ClickedRetryAdmission()).children("Retry"),
              )
            : model.requestStatus === "account-error"
            ? h.div.children(
                h.p.attr("role", "alert").children(model.user && !model.user.personId
                  ? "Use a signed-out window to request this repo anonymously." : "Check your account before requesting."),
                h.button.class("sh-btn").on("click", AppMessage.ClickedCheckRequestAccount()).children("Check account"),
              )
            : h.div.children(
                model.requestStatus === "submitted"
                  ? h.p.attr("role", "status").children(`Requested · #${model.requestPosition}`)
                  : h.button.class("sh-btn primary")
                      .attr("disabled", model.loading || model.requestStatus === "submitting" ? "" : undefined)
                      .on("click", AppMessage.ClickedRequestRepository())
                      .children(model.requestStatus === "submitting" ? "Requesting…" : "Request to add repo"),
                model.requestStatus === "error"
                  ? h.p.attr("role", "alert").children("Request failed. Try again.") : null,
              ),
        ),
        renderGateLocal(h),
      )
    }

    if (model.loading) {
      return h.div.class("sh-auth-gate").children(h.h1("smithers.sh"), h.p("Loading..."))
    }

    if (!model.authenticated) {
      const returnTo = typeof window !== "undefined" ? window.location.pathname : "/app"
      const primarySignIn =
        model.authMode === "github"
          ? `/api/auth/sign-in?return=${encodeURIComponent(returnTo)}`
          : `/auth/github?returnTo=${encodeURIComponent(returnTo)}`
      return h.main.class(GATE_CLASS).children(
        ...renderGateHeader(
          h,
          isRepositoryRoute(model.route) ? routeLabelOf(model.route) : "Terminal sandbox",
          isRepositoryRoute(model.route)
            ? `Sign in with GitHub to open ${routeLabelOf(model.route)}.`
            : "Sign in with GitHub to open a terminal sandbox.",
        ),
        h.div.class("sh-gate-action").children(
        model.error
          ? h.div.class("sh-error-banner").attr("role", "alert").children(
              h.span(`Session check failed: ${model.error}`),
              h.a.class("sh-btn").attr("href", returnTo).attr("target", "_self").children("Retry"),
            )
          : null,
        h.div.class("sh-row").children(
          h.a
            .class("sh-btn primary")
            .attr("href", primarySignIn)
            .attr("target", "_self")
            .children(model.authMode === "github" ? "Sign in with GitHub" : "Sign in (Maintainer)"),
          model.authMode === "dev"
            ? h.a
                .class("sh-btn")
                .attr(
                  "href",
                  `/auth/github?login=guest&role=user&returnTo=${encodeURIComponent(returnTo)}`,
                )
                .attr("target", "_self")
                .children("Sign in (Non-maintainer)")
            : null,
        ),
        ),
        renderGateLocal(h),
      )
    }

    const showSourceFailure = model.source?.state === "failed" && !model.sourceError &&
      (!model.sourceWorkspace || model.source.canAdd || model.source.canResume)
    const sourcePanel = isRepositoryRoute(model.route) ? h.div.class("sh-source-status").attr("data-request-id", model.source?.requestId).children(
      model.sourceBusy || model.source?.state === "requested" || model.source?.state === "importing"
        ? h.p.attr("role", "status").children(model.source?.requestId ? `${model.source.state === "importing" ? "Importing" : "Requested"} · ${model.source.requestId}` : model.source?.state === "importing" ? "Importing…" : model.source?.state === "requested" ? "Requested" : "Requesting…")
        : showSourceFailure ? h.p.attr("role", "alert").children(model.source?.error ?? "Import failed.") : null,
      model.sourceError ? h.p.attr("role", "alert").children(model.sourceError) : null,
      model.source?.canAdd ? h.button.class("sh-btn").attr("disabled", model.sourceBusy ? "" : undefined).on("click", AppMessage.ClickedAddSource()).children(model.sourceWorkspace ? "Import source" : "Add repo") : null,
      model.source?.canResume ? h.button.class("sh-btn").attr("disabled", model.sourceBusy ? "" : undefined).on("click", AppMessage.ClickedResumeSource()).children("Retry import") : null,
      !model.source && !model.sourceError ? h.p.attr("role", "status").children("Checking source…") : null,
      model.source?.state === "unadded" && !model.source.canAdd ? h.p.attr("role", "status").children("Awaiting setup") : null,
      model.sourceError || model.source?.state === "requested" || model.source?.state === "importing" ? h.button.class("sh-btn").attr("disabled", model.sourceBusy ? "" : undefined).on("click", AppMessage.ClickedRefreshSource()).children("Refresh") : null,
    ) : null
    if (isRepositoryRoute(model.route) && !model.sourceWorkspace) return h.main.class("sh-auth-gate sh-source-gate").children(h.h1(routeLabelOf(model.route)), sourcePanel)
    const active = activeSandboxOf(model)
    if (!active && model.error) {
      return h.main.class("sh-auth-gate").children(
        h.h1(routeLabelOf(model.route)),
        h.p.attr("role", "alert").children(model.error),
        h.button.class("sh-btn").on("click", AppMessage.ClickedRetryWorkspace()).children("Retry"),
      )
    }
    const isMaintainer = model.user?.role === "maintainer"
    const isRepoView = active?.repo !== null && active?.repo !== undefined
    const driverLabel = model.connected ? active?.lease.driver?.label ?? null : null

    return h.div.class("sh-shell").children(
      h.aside.class(model.sidebarOpen ? "sh-sidebar" : "sh-sidebar collapsed").children(
        h.div.class("sh-header").children(
          model.sidebarOpen
            ? h.a.class("sh-brand").attr("href", "/").children(routeLabelOf(model.route))
            : null,
          h.button
            .class("sh-btn")
            .attr("aria-expanded", String(model.sidebarOpen))
            .attr("aria-label", model.sidebarOpen ? "Collapse sidebar" : "Expand sidebar")
            .attr("title", model.sidebarOpen ? "Collapse sidebar" : "Expand sidebar")
            .on("click", AppMessage.ClickedToggleSidebar())
            .children(model.sidebarOpen ? "⟨" : "⟩"),
        ),

        sourcePanel,
        model.sidebarOpen && active
          ? h.div.class("sh-section").children(
              h.a.class("sh-btn").attr("target", "_self")
                .attr("href", "/cloud?source=" + encodeURIComponent(active.id))
                .children(!cloudSalesEnabled(import.meta.env.SH_CLOUD_SALES) ? "Cloud access" :
                  active.id.startsWith("cloud-") ? "Cloud usage & credits" : "Start a cloud fork"),
              active.id.startsWith("cloud-") ? h.a.class("sh-btn").attr("target", "_self")
                .attr("href", "/ci?sandboxId=" + encodeURIComponent(active.id))
                .children("View CI run") : null,
            )
          : null,
        model.sidebarOpen
          ? h.div.class("sh-section").children(
              h.div.class("sh-section-title").children(
                h.span("Control"),
                h.span(model.connected ? "live" : model.terminalConnecting ? "connecting" : "offline"),
              ),
              h.div.class("sh-row").children(
                h.span
                  .class(model.youAreDriver ? "sh-pill driving" : "sh-pill viewing")
                  .children(
                    model.youAreDriver
                      ? "● Driving"
                      : driverLabel
                        ? `○ Viewing (${driverLabel})`
                        : "○ Viewing",
                  ),
                !model.connected && !model.terminalConnecting && active && sandboxIsRunnable(active) && !model.stopRequests.includes(active.id)
                  ? h.button.class("sh-btn").on("click", AppMessage.ClickedReconnect()).children("Reconnect") : null,
                model.youAreDriver
                  ? h.button
                      .class("sh-btn")
                      .on("click", AppMessage.ClickedReleaseDriver())
                      .children("Release")
                  : model.canDrive
                    ? h.button
                        .class("sh-btn")
                        .on("click", AppMessage.ClickedClaimDriver())
                        .children("Drive")
                    : null,
              ),
              active && !model.canDrive && active.isMain
                ? h.div.class("sh-muted").children("main is maintainer-only — fork to edit")
                : null,
            )
          : null,

        model.sidebarOpen
          ? h.div.class("sh-section").children(
              h.div.class("sh-section-title").children(
                h.span("Sandboxes"),
                h.button
                  .class("sh-btn")
                  .attr("disabled", !active || !sandboxIsRunnable(active) || model.stopRequests.includes(active.id) ? "" : undefined)
                  .on("click", AppMessage.ClickedFork())
                  .children("Fork"),
              ),
              h.ul.class("sh-list").children(
                model.sandboxes.map((sb) =>
                  h.li.key(sb.id).children(
                    h.div.class("sh-row").children(
                      h.button
                        .class(sb.id === active?.id ? "sh-item active" : "sh-item")
                        .on("click", AppMessage.ClickedSelectSandbox({ sandboxId: sb.id }))
                        .children(
                          h.span(sb.isMain ? `${sb.branch} ★` : sb.branch),
                          sb.status === "stopping" ? h.span.class("sh-muted").children("Stopping") : null,
                          sb.status === "recovery-required" ? h.span.class("sh-error").children("Recovery required") : null,
                          h.span.class("sh-muted").children(
                            sb.commits.length > 0 ? `${sb.commits.length}c` : "",
                          ),
                          sb.storageReadError ? h.span.class("sh-error").attr("role", "alert").children(sb.storageReadError === "forbidden" ? "Storage access denied" : "Storage unavailable") : null,
                        ),
                      !sb.isMain && sb.status !== "stopped" && sb.status !== "recovery-required" && (sb.ownerId === model.user?.id || isMaintainer)
                        ? h.button
                            .class("sh-btn")
                            .attr("title", sb.status === "stopping" ? "Retry stop" : "Stop sandbox")
                            .attr("aria-label", sb.status === "stopping" ? "Retry stop" : "Stop sandbox")
                            .attr("disabled", model.stopRequests.includes(sb.id) ? "" : undefined)
                            .on("click", AppMessage.ClickedStopSandbox({ sandboxId: sb.id }))
                            .children(sb.status === "stopping" ? "Retry stop" : "×")
                        : null,
                    ),
                  ),
                ),
              ),
            )
          : null,

        model.sidebarOpen && isRepoView
          ? h.div.class("sh-section").children(
              h.div.class("sh-section-title").children(h.span("Changesets")),
              active && !active.isMain
                ? h.div.class("sh-row").children(
                    h.input
                      .class("sh-input")
                      .attr("aria-label", "Changeset title")
                      .attr("placeholder", "Changeset title...")
                      .value(model.changesetTitle)
                      .on("input", ({ value }) => AppMessage.ChangedChangesetTitle({ value })),
                    h.button
                      .class("sh-btn")
                      .attr("disabled", model.creatingChangeset ? "" : undefined)
                      .on("click", AppMessage.ClickedCreateChangeset())
                      .children("+"),
                  )
                : null,
              model.changesets.length === 0
                ? h.div.class("sh-muted").children("No stacked changesets")
                : h.div.class("sh-list").children(
                    model.changesets.map((cs) =>
                      h.div
                        .key(cs.id)
                        .class("sh-cs-card")
                        .attr("style", `margin-left: ${Math.min(cs.stackIndex * 10, 30)}px`)
                        .children(
                          h.div.class("sh-row").children(
                            h.span(cs.title),
                            h.span.class("sh-muted").children(cs.storageSnapshot ? cs.status : cs.status === "capturing" ? "capturing" : "unverified"),
                          ),
                          h.div.class("sh-muted").children(
                            `${cs.branch} → ${cs.baseBranch} · ${cs.commits.length} commits`,
                          ),
                          cs.status === "open" && cs.storageSnapshot && isMaintainer
                            ? h.button
                                .class("sh-btn primary")
                                .attr("disabled", model.mergingChangesets.some(m => m.changesetId === cs.id) ? "" : undefined)
                                .on(
                                  "click",
                                  AppMessage.ClickedMergeChangeset({ changesetId: cs.id }),
                                )
                                .children("Merge to main")
                            : cs.status === "capturing" && cs.authorId === model.user?.id
                              ? h.button.class("sh-btn").attr("disabled", model.creatingChangeset ? "" : undefined)
                                  .on("click", AppMessage.ClickedRetryChangesetCapture({ changesetId: cs.id })).children("Retry")
                              : null,
                        ),
                    ),
                  ),
            )
          : null,

        model.sidebarOpen
          ? h.div.class("sh-footer").children(
              model.user
                ? h.div.class("sh-row").children(
                    h.span.class("sh-muted").children(`@${model.user.login}`),
                    h.span.class("sh-pill").children(
                      model.quota?.unlimited
                        ? "maintainer"
                        : `${model.quota?.activeSandboxes ?? 0}/${model.quota?.maxSandboxes ?? 2} boxes`,
                    ),
                  )
                : null,
              h.div.class("sh-row").children(
                h.button
                  .class("sh-btn")
                  .attr("disabled", model.mintAttempt || model.copyAttempt ? "" : undefined)
                  .on("click", AppMessage.ClickedMintMcp())
                  .children("MCP / CLI"),
                h.form
                  .attr("method", "post")
                  .attr("action", "/auth/logout")
                  .children(
                    h.button
                      .class("sh-btn")
                      .attr("type", "submit")
                      .children("Sign out"),
                  ),
              ),
              model.pairing
                ? h.pre
                    .class("sh-mcp-box")
                    .children(`MCP: ${model.pairing.mcpUrl}\nCLI: ${model.pairing.cliCommand}`)
                : null,
              model.pairing
                ? h.div.class("sh-row").children(
                    h.button
                      .class("sh-btn")
                      .attr("disabled", model.mintAttempt || model.copyAttempt ? "" : undefined)
                      .on("click", AppMessage.ClickedCopyPairing({ target: "token" }))
                      .children(model.pairingCopied === "token" ? "Copied token" : "Copy token"),
                    h.button
                      .class("sh-btn")
                      .attr("disabled", model.mintAttempt || model.copyAttempt ? "" : undefined)
                      .on("click", AppMessage.ClickedCopyPairing({ target: "command" }))
                      .children(
                        model.pairingCopied === "command" ? "Copied command" : "Copy command",
                      ),
                  )
                : null,
            )
          : null,
      ),

      h.main.class("sh-terminal-area").children(
        model.error
          ? h.div.class("sh-error-banner").attr("role", "alert").children(
              h.span(model.error),
              h.button
                .class("sh-btn")
                .on("click", AppMessage.ClickedDismissError())
                .children("×"),
            )
          : null,
        active && sandboxIsRunnable(active)
          ? h.div.key("terminal")
              .class("sh-terminal-host")
              .onMount(
                Mount.map(
                  TerminalMount({
                    sandboxId: active.id,
                    attachmentId: model.terminalAttachment,
                    wsUrl: wsUrlForBrowser(active.id),
                    readOnly: !model.youAreDriver,
                    driverCommandSeq: model.driverCommandSeq,
                    driverCommand: model.driverCommand,
                  }),
                  (frame) => AppMessage.TerminalEvent({ ...frame, routeVersion: model.routeVersion }),
                ),
              )
          : h.div.class("sh-auth-gate").children(h.p.attr("role", "status").children(active?.status === "recovery-required" ? recoveryMessage(active) : active?.status === "stopping" ? "Stopping" : active?.status === "stopped" ? "Stopped" : "Starting sandbox...")),
      ),
    )
  },
})
