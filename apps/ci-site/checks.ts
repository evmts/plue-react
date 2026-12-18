// Public names only. Never forward provider responses or the private heartbeat.
export const cloudChecks = [
  { name: "workspace hub", url: "https://smithers.sh/api/health", service: "smithers-sh" },
  { name: "cloud API", url: "https://api.smithers.sh/api/health", service: "smithers" },
  { name: "build cache", url: "https://build.smithers.sh/healthz" },
  { name: "session sign-in required", url: "https://smithers.sh/api/cloud", signedOut: true },
  { name: "billing sign-in required", url: "https://smithers.sh/api/billing/account", signedOut: true }
] as const

export const probes: readonly string[] = [
  "homepage and pinned CLI", "default npm executable", "npm preview executables", "quickstart", "contact form",
  "inquiry validation", "bug intake", "measurement", "registry scan",
  ...cloudChecks.map(({ name }) => name)
]
