/**
 * Navigates the current browser tab to `url` (e.g. Stripe Checkout).
 * @throws {never}
 */
export function redirectBrowser(url: string): void {
  if (typeof window !== "undefined") {
    window.location.assign(url)
  }
}

/**
 * Opens `url` in a new browser tab safely (e.g. GitHub fork fallback).
 * @throws {never}
 */
export function openBrowserTab(url: string): void {
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer")
  }
}

// Persist only opaque attempt IDs, never provider URLs or grant payloads.
/** @throws {never} */
export function purchaseKeys() {
  const attempts = new Map<string, string>()
  const current = (key: string) => {
    const name = "smithers:compute:" + key
    const existing = attempts.get(key)
    if (existing) return existing
    let id = crypto.randomUUID() as string
    try {
      id = sessionStorage.getItem(name) || id
      sessionStorage.setItem(name, id)
    } catch { /* Storage unavailable. Keep retries stable for this page. */ }
    attempts.set(key, id)
    return id
  }
  const forget = (key: string) => {
    attempts.delete(key)
    try { sessionStorage.removeItem("smithers:compute:" + key) } catch { /* In-memory only. */ }
  }
  return { current, forget }
}

/** @throws {never} */
export function returnedOrder() {
  return typeof window === "undefined" ? "" : new URLSearchParams(window.location.search).get("order") ?? ""
}

export function checkoutDestination(value: string): boolean {
  try { return new URL(value).origin === "https://checkout.stripe.com" }
  catch { return false }
}
