/** Runs in every document of the page, frames included: reports each mark once it is laid out. */
export const watch = (): void => {
  const report = (records: ReadonlyArray<MutationRecord>): void => {
    let text = ""
    for (const { addedNodes, target, type } of records) {
      if (type === "characterData") text += (target as CharacterData).data
      else for (const node of addedNodes) if (node.nodeName !== "SCRIPT") text += node.textContent
    }
    const marks = Array.from(text.matchAll(/§(\d+)/g), (match) => Number(match[1]))
    if (marks.length === 0) return
    // Reading a size makes the browser lay the change out now, on every side alike.
    document.documentElement.getBoundingClientRect()
    window.top!.postMessage({ marks, at: performance.timeOrigin + performance.now() }, "*")
  }
  new MutationObserver(report).observe(document, { childList: true, characterData: true, subtree: true })
}
