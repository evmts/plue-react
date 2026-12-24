// Exercise the same toolbar choices that a person uses.
export async function toolbarAction(page, key) {
  if (["new", "guide", "generate", "create-flow"].includes(key)) await page.click("#new-flow")
  if (["preview", "run-history"].includes(key)) await page.click("#play-options")
  await page.locator(`[data-action="${key}"]:visible`).first().click()
}
