import type { CodeStorage, GitProxy } from "@smthrs/effect-code-storage"
import type { CiJob } from "@smthrs/sandbox"
import { pinnedCheckoutExit } from "../../src/features/runs/checkoutStage.ts"
import { FORGE_HOST, WORKSPACE } from "../../src/features/terminal/contract.ts"

// How a branch's machine checks the branch out (decision 0013 §2, `terminal/Open` step 2): a clone of the one
// branch into /workspace, through the forge proxy, whose remote names no credential. A machine that has a checkout
// keeps it. An unresolved HEAD never authorizes deleting files; clone refuses a nonempty workspace.

/** Ordinary namespace checkout depth: enough for `git log`, cheap to read from the forge. */
export const DEPTH = 50

/** The git remote the box clones from: the forge proxy's own host, which the box can't leave. */
export const forgeRemote = (owner: string, name: string): string =>
  `http://${FORGE_HOST}/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`

/**
 * Why a checkout failed, by its exit code, so a failure says where it broke without its output: the forge didn't
 * answer the ref list (`forge`), it answered without the branch (`branch`), or cloning the branch failed (`clone`). Pinned jobs distinguish initialization, remote configuration, fetch
 * and writing the working copy. Older pinned receipts used 72 for any of the first three commands.
 */
export const CHECKOUT_FAILURES: Readonly<Record<number, "forge" | "branch" | "clone">> = {
  70: "forge", 71: "branch", 72: "clone", [pinnedCheckoutExit.init]: "clone", [pinnedCheckoutExit.remote]: "clone",
  [pinnedCheckoutExit.fetch]: "clone", [pinnedCheckoutExit.worktree]: "clone",
}

/** Bounded machine-side transport diagnostics derived from checkout exit and stderr. Never contains stderr text. */
export interface CheckoutTransportDiagnostics {
  readonly checkoutTransportCause?: CiJob.CheckoutTransportCause
  readonly checkoutHttpStatus?: CiJob.CheckoutHttpStatus
}

const HTTP_STATUS_PATTERNS: ReadonlyArray<RegExp> = [
  /\bThe requested URL returned error:\s*([1-5]\d{2})\b/i,
  /\bRPC failed;\s*HTTP\s+([1-5]\d{2})\b/i,
  /\breturned error:\s*([1-5]\d{2})\b/i,
  /\bstatus code\s+([1-5]\d{2})\b/i,
  /\bHTTP(?:\/[123](?:\.[01])?)?\s+([45]\d{2})\b/,
]

const LOCAL_STORAGE_PATTERN = /\b(?:No space left on device|Disk quota exceeded|Read-only file system|Permission denied|Operation not permitted|Input\/output error|Unable to create|cannot lock ref|cannot mkdir|already exists and is not an empty directory|insufficient permission|failed to write|unable to write)\b/i
const HTTP_NOT_FOUND_PATTERN = /\bfatal:\s+repository\s+'https?:\/\/[^'\r\n]+'\s+not found\b/i
const HTTP_AUTH_PATTERN = /\b(?:Authentication failed for|could not read (?:Username|Password) for)\s+'https?:\/\/[^'\r\n]+'/i
const HTTP_OTHER_PATTERN = /\b(?:unable to update url base from redirection|curl\s+22)\b/i
const DNS_PATTERN = /\b(?:Could not resolve host|Could not resolve proxy|Resolving timed out|Name or service not known|Temporary failure in name resolution|nodename nor servname provided|No address associated with hostname|getaddrinfo|curl\s+[56])\b/i
const MISSING_OBJECT_PATTERN = /\b(?:Server does not allow request for unadvertised object|upload-pack:\s*not our ref|not our ref\b|couldn't find remote ref|Remote branch\b[^\r\n]*\bnot found|no such ref was fetched|does not have commit|not a valid object name|fatal:\s+bad object\b|want\s+[0-9a-f]{40}\s+not valid)\b/i
const SIGNAL_SENTINEL_PATTERN = /\bsmithers-checkout-signal:(?:129|1[3-9]\d|2[0-4]\d|25[0-5])\b/
const INTERRUPTED_PATTERN = /\b(?:died of signal|unexpected disconnect|the remote end hung up unexpectedly|early EOF|Connection reset by peer|Connection timed out|Operation timed out|Failed to connect|Could not connect|Connection refused|Empty reply from server|transfer closed|Recv failure|Send failure|Broken pipe|HTTP\/[23] stream \d+ was not closed cleanly|SSL_|GnuTLS|TLS\b|timed out|Network is unreachable|No route to host|Software caused connection abort|curl\s+(?:7|18|28|35|52|55|56))\b/i
const KILLED_PATTERN = /(?:^|[:\s])(?:Killed|Terminated)(?:\s|$)/
const PACK_PATTERN = /\b(?:index-pack failed|unpack-objects failed|invalid index-pack output|bad pack|pack has bad object|packfile|corrupt|inflate returned|zlib|non-monotonic index|did not send all necessary objects|unable to unpack|SHA1 collision|pack-objects died|unable to read tree)\b/i

const httpStatusOf = (text: string): CiJob.CheckoutHttpStatus | undefined => {
  for (const pattern of HTTP_STATUS_PATTERNS) {
    const match = pattern.exec(text)
    if (match === null) continue
    const code = Number.parseInt(match[1]!, 10)
    if (Number.isInteger(code) && code >= 100 && code <= 599) return code
  }
  return undefined
}

/**
 * Classifies a failed checkout's machine-side transport cause from its exit code and bounded stderr, stripping
 * untrusted `remote:` sideband lines first. Returns only closed enum values (plus a bounded 100–599 HTTP status when
 * observed), never raw stderr, URLs, paths, or secrets. Returns `{}` for branch-absent exit 71 (where ref listing
 * succeeded) and `{ checkoutTransportCause: "unknown" }` for any other unclassified failure so live failures stay
 * distinct from historical receipts that omit the field.
 */
export const classifyCheckoutTransport = (exitCode: number, stderr: string): CheckoutTransportDiagnostics => {
  if (exitCode === 71) return {}
  // Ignore remote sideband banners so untrusted repository output cannot spoof local transport classification.
  const local = stderr
    .split(/\r?\n/)
    .filter((line) => !/^\s*remote:\s/i.test(line))
    .join("\n")

  if (LOCAL_STORAGE_PATTERN.test(local)) return { checkoutTransportCause: "pack_storage" }

  const status = httpStatusOf(local)
  if (status !== undefined) return { checkoutTransportCause: "http_status", checkoutHttpStatus: status }
  if (HTTP_NOT_FOUND_PATTERN.test(local)) return { checkoutTransportCause: "http_status", checkoutHttpStatus: 404 }
  if (HTTP_AUTH_PATTERN.test(local)) return { checkoutTransportCause: "http_status", checkoutHttpStatus: 401 }
  if (HTTP_OTHER_PATTERN.test(local)) return { checkoutTransportCause: "http_status" }

  if (DNS_PATTERN.test(local)) return { checkoutTransportCause: "dns" }
  if (MISSING_OBJECT_PATTERN.test(local)) return { checkoutTransportCause: "missing_object" }
  if (exitCode > 128 || SIGNAL_SENTINEL_PATTERN.test(local) || INTERRUPTED_PATTERN.test(local) || KILLED_PATTERN.test(local)) {
    return { checkoutTransportCause: "interrupted" }
  }
  if (PACK_PATTERN.test(local)) return { checkoutTransportCause: "pack_storage" }

  return { checkoutTransportCause: "unknown" }
}

const script = (namespace: CodeStorage.RefNamespace) => [
  "set -e",
  // Files the clone writes are the `workspace` group's to change too: every person's shell shares the checkout.
  "umask 002",
  // Preserve signal termination (>128) on stderr without changing the checkout stage's exit code.
  `fail() { rc=$1; code=$2; if [ "$rc" -gt 128 ]; then printf 'smithers-checkout-signal:%s\\n' "$rc" >&2 || true; fi; exit "$code"; }`,
  // A CI job's machine names a commit, not a branch: it fetches that one commit by its id and checks it out detached,
  // since a pull request's head from a fork is no branch of the repository. Its image may hold another commit's
  // checkout as a base (infra/gate/Dockerfile): only the commit itself counts as checked out, and the fetch brings
  // what the commit adds to it.
  `if printf '%s' "$1" | grep -Eq '^[0-9a-f]{40}$'; then`,
  `  [ "$(git -C ${WORKSPACE} rev-parse --verify -q HEAD 2>/dev/null)" = "$1" ] && exit 0`,
  // A machine stopped mid-checkout left the repository and its origin: set it again, never fail on it.
  `  git init --quiet ${WORKSPACE} || fail $? ${pinnedCheckoutExit.init}`,
  `  git -C ${WORKSPACE} remote set-url origin "$2" 2>/dev/null || git -C ${WORKSPACE} remote add origin "$2" || fail $? ${pinnedCheckoutExit.remote}`,
  `  git -C ${WORKSPACE} fetch --quiet --depth 1 origin "$1" || fail $? ${pinnedCheckoutExit.fetch}`,
  `  git -C ${WORKSPACE} -c advice.detachedHead=false checkout --quiet --force --detach FETCH_HEAD || fail $? ${pinnedCheckoutExit.worktree}`,
  "  exit 0",
  "fi",
  `if git -C ${WORKSPACE} rev-parse --verify -q HEAD >/dev/null 2>&1; then exit 0; fi`,
  `refs=$(git ls-remote --heads "$2") || fail $? 70`,
  `printf '%s\\n' "$refs" | awk -v ref="refs/heads/$1" '$2 == ref { found = 1 } END { exit !found }' || exit 71`,
  `git clone --quiet ${namespace === "ephemeral" ? "" : `--depth ${DEPTH} `}--branch "$1" --single-branch "$2" ${WORKSPACE} || fail $? 72`,
].join("\n")

/**
 * The command that checks branch `branch` of `remote` out in /workspace unless it is there; `branch` may instead be a
 * commit's 40-hex id, which a CI job's machine checks out alone and detached. The branch and the remote travel as
 * arguments, never inside the script, so no name can change what runs.
 * Ephemeral refs use full history because their scoped proxy disallows shallow negotiation.
 */
export const checkoutArgv = (branch: string, remote: string, namespace: CodeStorage.RefNamespace = "default"): Array<string> =>
  ["sh", "-c", script(namespace), "checkout", branch, remote]

const SAFE_SFS_VIEW_ID = /^[A-Za-z0-9._-]{1,128}$/
const GIT_SHA40 = /^[0-9a-f]{40}$/

/**
 * Opt-in SFS Copy-on-Write workspace checkout parameters for hosted CI jobs.
 *
 * Forks a committed-only private CoW view from the node's SFS daemon, verifies
 * real `fuse.sfs` mount identity via `/proc/self/mountinfo`, and verifies BOTH
 * `HEAD` commit SHA and `HEAD^{tree}` OID before any CI step runs.
 */
export interface SfsCheckoutOptions {
  /** Canonical repository identifier mounted on the SFS daemon (e.g. `org/repo`). */
  readonly repo: string
  /** Expected 40-hex commit SHA pinned for this job. */
  readonly sha: string
  /** Expected 40-hex Git tree OID (`HEAD^{tree}`), verified before any step executes. */
  readonly expectedTreeOid: string
  /** Safe per-job view identifier matching `/^[A-Za-z0-9._-]{1,128}$/`. */
  readonly viewId: string
  /** SFS mount root inside the container (default `/s`). */
  readonly mountRoot?: string | undefined
  /** Loopback SFS control-plane base URL (default `http://127.0.0.1:7781`). */
  readonly ctlUrl?: string | undefined
  /** Target workspace path exposed to CI steps (default `/workspace`). */
  readonly workspace?: string | undefined
}

const sfsCheckoutScript = [
  "set -eu",
  "umask 002",
  // Verify $1 is genuinely backed by an SFS FUSE mount before trusting or forking any view.
  `awk -v target="$1" '$5 == target { for (i = 7; i <= NF; i++) if ($i == "-") { fs = $(i + 1); if (fs == "fuse.sfs" || substr(fs, 1, 9) == "fuse.sfs.") found = 1; break } } END { exit !found }' /proc/self/mountinfo || exit ${pinnedCheckoutExit.init}`,
  // Fork an isolated committed-only private CoW view via the loopback control plane.
  `test -n "\${SFS_CTL_TOKEN:-}" || exit ${pinnedCheckoutExit.init}`,
  `curl --max-time 15 -fsS -X POST -H 'Content-Type: application/json' -H "Authorization: Bearer $SFS_CTL_TOKEN" -d "$2" "$4/ctl/views" >/dev/null || exit ${pinnedCheckoutExit.fetch}`,
  'cleanup() { curl --max-time 5 -fsS -X DELETE -H "Authorization: Bearer $SFS_CTL_TOKEN" "$4/ctl/views/$3" >/dev/null 2>&1 || true; }',
  "trap 'cleanup \"$@\"' EXIT",
  'view_path="$1/.views/$3"',
  `test -d "$view_path" || exit ${pinnedCheckoutExit.worktree}`,
  // Reject unverifiable mounts before touching the job workspace. Use a clean Git worktree.
  `[ "$(git -C "$view_path" rev-parse --verify -q HEAD 2>/dev/null)" = "$6" ] || exit ${pinnedCheckoutExit.worktree}`,
  `[ "$(git -C "$view_path" rev-parse --verify -q 'HEAD^{tree}' 2>/dev/null)" = "$7" ] || exit ${pinnedCheckoutExit.worktree}`,
  `git -C "$view_path" diff-index --quiet HEAD -- || exit ${pinnedCheckoutExit.worktree}`,
  'if [ "$5" != "$view_path" ]; then',
  `  if [ -d "$5" ] && [ ! -L "$5" ]; then rmdir "$5" || exit ${pinnedCheckoutExit.init}; fi`,
  `  ln -sT "$view_path" "$5" || exit ${pinnedCheckoutExit.worktree}`,
  "fi",
  "trap - EXIT",
].join("\n")

/**
 * Opt-in hosted CI checkout command using a node-local SFS daemon to fork a
 * committed-only private CoW view instead of cloning from scratch.
 *
 * All dynamic values (`mountRoot`, JSON `payload`, `viewId`, `ctlUrl`,
 * `workspace`, `sha`, `expectedTreeOid`) travel as positional arguments, never
 * interpolated into the shell script or JSON string literals.
 */
export const sfsCheckoutArgv = (options: SfsCheckoutOptions): Array<string> => {
  if (!SAFE_SFS_VIEW_ID.test(options.viewId) || options.viewId === "." || options.viewId === "..") {
    throw new Error(`Invalid SFS viewId: ${options.viewId}`)
  }
  if (!GIT_SHA40.test(options.sha)) {
    throw new Error(`Invalid SFS commit sha: ${options.sha}`)
  }
  if (!GIT_SHA40.test(options.expectedTreeOid)) {
    throw new Error(`Invalid SFS expectedTreeOid: ${options.expectedTreeOid}`)
  }
  const mountRoot = options.mountRoot ?? "/s"
  const ctlUrl = options.ctlUrl ?? "http://127.0.0.1:7781"
  if (!/^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/.test(ctlUrl)) throw new Error("SFS requires a local controller")
  const workspace = options.workspace ?? WORKSPACE
  const payload = JSON.stringify({
    viewId: options.viewId,
    repoId: options.repo,
    includeDirty: false,
    includeScratch: false,
    writable: true,
    ephemeral: true,
  })
  return [
    "sh",
    "-c",
    sfsCheckoutScript,
    "sfs-checkout",
    mountRoot,
    payload,
    options.viewId,
    ctlUrl,
    workspace,
    options.sha,
    options.expectedTreeOid,
  ]
}

const FORGE_STAGE_OUTCOMES: ReadonlySet<string> = new Set<CiJob.CheckoutForgeStageOutcome>([
  "ok",
  "refused",
  "transport",
  "redirect",
  "broken",
  "1xx",
  "2xx",
  "3xx",
  "4xx",
  "5xx",
])

const forgeStageOutcomeOf = (outcome: string, status: number): CiJob.CheckoutForgeStageOutcome =>
  FORGE_STAGE_OUTCOMES.has(outcome)
    ? (outcome as CiJob.CheckoutForgeStageOutcome)
    : status < 300
    ? "ok"
    : (`${Math.floor(status / 100)}xx` as CiJob.CheckoutForgeStageOutcome)

const forgeStageReceiptOf = (
  source: "proxy" | "upstream",
  outcome: string,
  status: number,
): CiJob.CheckoutForgeStageReceipt | undefined =>
  Number.isInteger(status) && status >= 100 && status <= 599
    ? { source, status, outcome: forgeStageOutcomeOf(outcome, status) }
    : undefined

/**
 * In-memory per-checkout forge proxy tracker attached to a branch machine for the duration of one checkout command.
 * Records only closed routing enums, upstream selection, and bounded HTTP statuses; never URLs, paths, or stderr.
 */
export interface CheckoutForgeTracker {
  readonly onHostMismatch: () => void
  readonly onNoBranch: () => void
  readonly onUnscoped: (status: number) => void
  readonly onFailed: () => void
  readonly onResponse: (upstream: CiJob.CheckoutForgeUpstream, observation: GitProxy.Observation) => void
  readonly snapshot: () => CiJob.CheckoutForgeReceipt
}

/** Creates an isolated per-checkout forge tracker starting in `"unreached"`. */
export const createCheckoutForgeTracker = (): CheckoutForgeTracker => {
  let routing: CiJob.CheckoutForgeRouting = "unreached"
  let upstream: CiJob.CheckoutForgeUpstream | undefined
  let infoRefs: CiJob.CheckoutForgeStageReceipt | undefined
  let uploadPack: CiJob.CheckoutForgeStageReceipt | undefined
  let refused: CiJob.CheckoutForgeStageReceipt | undefined
  return {
    onHostMismatch: () => {
      if (routing === "unreached") routing = "host_mismatch"
    },
    onNoBranch: () => {
      if (routing === "unreached" || routing === "host_mismatch") routing = "no_branch"
    },
    onUnscoped: (status) => {
      if (routing !== "reached") routing = "unscoped"
      const stage = forgeStageReceiptOf("proxy", "refused", status)
      if (stage !== undefined) refused = stage
    },
    onFailed: () => {
      if (routing !== "reached") routing = "failed"
    },
    onResponse: (selectedUpstream, observation) => {
      routing = "reached"
      upstream = selectedUpstream
      const stage = forgeStageReceiptOf(observation.source, observation.outcome, observation.status)
      if (stage === undefined) return
      if (observation.service === "info-refs") infoRefs = stage
      else if (observation.service === "upload-pack") uploadPack = stage
      else refused = stage
    },
    snapshot: () => ({
      routing,
      ...(upstream === undefined ? {} : { upstream }),
      ...(infoRefs === undefined ? {} : { infoRefs }),
      ...(uploadPack === undefined ? {} : { uploadPack }),
      ...(refused === undefined ? {} : { refused }),
    }),
  }
}

/** Bounded flat log annotations for a checkout forge receipt. Never contains URLs, paths, stderr, or secrets. */
export const checkoutForgeLogFields = (receipt: CiJob.CheckoutForgeReceipt): Record<string, string | number> => ({
  forgeRouting: receipt.routing,
  ...(receipt.upstream === undefined ? {} : { forgeUpstream: receipt.upstream }),
  ...(receipt.infoRefs === undefined ? {} : {
    forgeInfoRefsSource: receipt.infoRefs.source,
    forgeInfoRefsStatus: receipt.infoRefs.status,
    forgeInfoRefsOutcome: receipt.infoRefs.outcome,
  }),
  ...(receipt.uploadPack === undefined ? {} : {
    forgeUploadPackSource: receipt.uploadPack.source,
    forgeUploadPackStatus: receipt.uploadPack.status,
    forgeUploadPackOutcome: receipt.uploadPack.outcome,
  }),
  ...(receipt.refused === undefined ? {} : {
    forgeRefusedSource: receipt.refused.source,
    forgeRefusedStatus: receipt.refused.status,
    forgeRefusedOutcome: receipt.refused.outcome,
  }),
})

/** Bounded flat span attributes for a checkout forge receipt. Never contains URLs, paths, stderr, or secrets. */
export const checkoutForgeSpanAttributes = (receipt: CiJob.CheckoutForgeReceipt): Record<string, string | number> => ({
  "ci.checkout.forge.routing": receipt.routing,
  ...(receipt.upstream === undefined ? {} : { "ci.checkout.forge.upstream": receipt.upstream }),
  ...(receipt.infoRefs === undefined ? {} : {
    "ci.checkout.forge.info_refs.source": receipt.infoRefs.source,
    "ci.checkout.forge.info_refs.status": receipt.infoRefs.status,
    "ci.checkout.forge.info_refs.outcome": receipt.infoRefs.outcome,
  }),
  ...(receipt.uploadPack === undefined ? {} : {
    "ci.checkout.forge.upload_pack.source": receipt.uploadPack.source,
    "ci.checkout.forge.upload_pack.status": receipt.uploadPack.status,
    "ci.checkout.forge.upload_pack.outcome": receipt.uploadPack.outcome,
  }),
  ...(receipt.refused === undefined ? {} : {
    "ci.checkout.forge.refused.source": receipt.refused.source,
    "ci.checkout.forge.refused.status": receipt.refused.status,
    "ci.checkout.forge.refused.outcome": receipt.refused.outcome,
  }),
})
