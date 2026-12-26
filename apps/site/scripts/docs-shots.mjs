/**
 * The docs' screenshots of the web app (apps/mvp), one entry per UI step.
 *
 * `prepare` brings the page to the step from a fresh local database and waits
 * on the controls the shot shows. It never submits a form, so a capture writes
 * no data and calls no model. It may return the part of the page to show;
 * otherwise the shot is the whole window. A value left by earlier local use fails the
 * shot instead of being published.
 */

const empty = async (locator, name) => {
  if ((await locator.inputValue()) !== "") throw new Error(`${name} already has a value; capture from a fresh local database`)
}

export const shots = [
  {
    id: "settings-api-key",
    path: "/app/settings",
    alt: "The API key form in Settings with Protocol, Base URL, Key and a model for each tier",
    prepare: async (page) => {
      const section = page.getByRole("region", { name: "Your model", exact: true })
      await section.waitFor()
      if (await section.getByRole("listitem").count() > 0) throw new Error("a model connection is saved; capture from a fresh local database")
      await section.getByRole("button", { name: "Add", exact: true }).click()
      await page.getByRole("button", { name: "API key", exact: true }).click()
      await page.getByRole("form", { name: "API key", exact: true }).waitFor()
      // Only the dialog: local sign-in can't load the Connected agents behind it.
      return page.getByRole("dialog")
    }
  },
  {
    id: "flows-new",
    path: "/app/flows/new",
    alt: "The New flow form with the name greet and what the flow should do",
    prepare: async (page) => {
      const form = page.getByRole("region", { name: "New flow", exact: true })
      const name = form.getByRole("textbox", { name: "Name", exact: true })
      // The page gives up on restoring its editors after a few seconds, which a dev server's first load can outlast.
      const gaveUp = page.getByText("Device storage unavailable")
      for (let reloads = 0; reloads < 3; reloads++) {
        await name.or(gaveUp).waitFor()
        if (await name.isVisible()) break
        await page.reload({ waitUntil: "domcontentloaded" })
      }
      await name.waitFor()
      await empty(name, "Name")
      await name.fill("greet")
      await form.getByRole("textbox", { name: "What it should do", exact: true }).fill("Return a greeting")
      await form.getByRole("button", { name: "Draft", exact: true }).waitFor()
      return form
    }
  },
  {
    id: "commands-list",
    path: "/app",
    alt: "Typing / in Chat lists the available commands with a description of each",
    prepare: async (page) => {
      // The last of the page to load, in its header and in its Overview.
      await page.getByRole("button", { name: "Report a bug" }).or(page.getByRole("link", { name: "Report a bug" })).waitFor()
      await page.getByText("No saved projects").waitFor()
      const composer = page.getByRole("textbox", { name: "Message Smithers", exact: true })
      if (!(await composer.isVisible())) await page.keyboard.press("ControlOrMeta+k")
      await composer.waitFor()
      await composer.fill("/")
      await page.getByRole("option", { name: /^\/theme/ }).waitFor()
    }
  }
]
