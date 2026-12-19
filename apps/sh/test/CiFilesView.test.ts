// @vitest-environment happy-dom
import { Stream } from "effect"
import { expect, it, vi } from "vitest"
import { mountCi } from "../src/ui/CiPage.ts"

it("pages declared inputs and filters them by the labelled search field", async () => {
  const root = document.body.appendChild(document.createElement("div"))
  const label = "//web:build"
  const viewer = mountCi(root, Stream.make({
    id: "run", title: "Build", status: "passed", durationMs: 1, results: [{ label, status: "ran" }],
  }), {
    index: [{ label, dependencies: [], inputs: Array.from({ length: 161 }, (_, i) => ({ path: `file-${1000 + i}.ts` })) }],
  })
  try {
    const rows = () => root.querySelectorAll(".ci-tree button[aria-pressed]")
    await vi.waitFor(() => expect(root.querySelector(".ci-modes")).toBeTruthy())
    root.querySelector<HTMLButtonElement>(".ci-modes button:last-child")!.click()
    await vi.waitFor(() => expect(rows()).toHaveLength(160))
    const more = root.querySelector<HTMLButtonElement>('.ci-tree [data-slot="button"]')!
    expect(more.textContent).toBe("Show more")
    more.click()
    await vi.waitFor(() => expect(rows()).toHaveLength(161))
    expect(more.isConnected).toBe(false)
    const search = root.querySelector<HTMLInputElement>('input[type="search"]')!
    expect(search.labels?.[0]?.textContent).toBe("Find a file or folder")
    search.value = "FILE-1160"
    search.dispatchEvent(new Event("input", { bubbles: true }))
    await vi.waitFor(() => expect(rows()).toHaveLength(1))
    expect(rows()[0]?.textContent).toBe("file-1160.ts")
  } finally {
    viewer.interruptUnsafe()
    root.remove()
  }
})
