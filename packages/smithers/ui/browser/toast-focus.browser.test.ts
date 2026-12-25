/** The toast stack's keyboard in real Chromium: `bun test browser/toast-focus.browser.test.ts`. */
import { expect, test } from "bun:test";
import { build } from "esbuild";
import { join } from "node:path";
import { chromium } from "playwright";

// Keyed as apps/mvp's Notices keys it: an entry's next version is a new toast.
const contents = `/** @jsxImportSource react */
import { useState } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { Toast, ToastStack } from "./ToastStack";
const acts = window.acts = [];
function Host() {
  const [entries, setEntries] = useState([]);
  window.show = (next) => flushSync(() => setEntries(next.split(" ")));
  return <>
    <button onClick={() => acts.push("run")}>Run</button>
    <textarea />
    <ToastStack>{entries.map((entry) => <Toast key={entry} data-subject={entry[0]} tone="working"
      onOpen={() => acts.push("open " + entry[0])}
      onHide={() => { acts.push("hide " + entry[0]); setEntries(entries.filter((other) => other !== entry)); }} />)}</ToastStack>
  </>;
}
createRoot(document.getElementById("app")).render(<Host />);`;

test("a toast that leaves passes the keyboard on, a held key acts once, a pointer or field is left alone", async () => {
  const stdin = { contents, loader: "tsx" as const, resolveDir: join(import.meta.dir, "../src/agent-status") };
  const define = { "process.env.NODE_ENV": "\"production\"" };
  const host = await build({ stdin, bundle: true, write: false, jsx: "automatic", define });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<div id="app"></div>`);
    await page.addScriptTag({ content: host.outputFiles[0]!.text });
    const show = (entries: string) => page.evaluate(`show("${entries}")`);
    const hold = async (key: string) => {
      for (let repeat = 0; repeat < 3; repeat++) await page.keyboard.down(key);
      await page.keyboard.up(key);
    };
    // What the controls did since last asked, then the toast or element holding focus.
    const acts = () =>
      page.evaluate(`[...acts.splice(0), document.activeElement.closest("[data-subject]")?.dataset.subject ?? document.activeElement.tagName]`);
    await page.locator("button").focus();
    await show("a1 b1");
    await page.keyboard.press("Alt+KeyT");
    await show("b1 a2");
    await page.keyboard.press("Enter");
    expect(await acts()).toEqual(["open a", "a"]);
    await hold("h");
    expect(await acts()).toEqual(["hide a", "b"]);
    await page.keyboard.press("Tab");
    await hold("Enter");
    expect(await acts()).toEqual(["hide b", "BUTTON"]);
    await page.keyboard.press("Enter");
    expect(await acts()).toEqual(["run", "BUTTON"]);
    await page.locator("textarea").click();
    await show("a3 b2");
    await page.keyboard.type("h");
    expect(await page.locator("textarea").inputValue()).toBe("h");
    await page.getByLabel("Hide").first().click();
    await page.keyboard.press("h");
    expect(await acts()).toEqual(["hide a", "BODY"]);
  } finally {
    await browser.close();
  }
}, 60_000);
