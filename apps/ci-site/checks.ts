// Public names only. Never forward provider responses or the private heartbeat.
export const cloudChecks = [
  { name: "workspace hub", url: "https://smithers.sh/api/health", service: "smithers-sh" },
  { name: "cloud API", url: "https://api.smithers.sh/api/health", independent: true },
  { name: "build cache", url: "https://build.smithers.sh/healthz", cacheContract: "result-only-v1" },
  { name: "session sign-in required", url: "https://smithers.sh/api/cloud", signedOut: true },
  { name: "billing sign-in required", url: "https://smithers.sh/api/billing/account", signedOut: true }
] as const

export const components = {
  preview: ["homepage and pinned CLI", "npm preview executables", "quickstart"],
  defaultInstall: ["default npm executable"],
  site: ["contact form", "inquiry validation", "bug intake", "measurement", "registry scan"],
  cloud: cloudChecks.map(({ name }) => name)
} as const

// Preserve the public order used by the monitor and existing API readers.
export const probes: readonly string[] = [
  components.preview[0], ...components.defaultInstall, ...components.preview.slice(1),
  ...components.site, ...components.cloud
]
